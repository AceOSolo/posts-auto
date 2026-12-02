import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashToken } from '../auth/auth.ts';
import { approvalLinkMedia, confirmApprovalLink, createApprovalLink, previewApprovalLink } from './approval-links.ts';
import { decidePost, editPostText } from './post-actions.ts';
import { setFirstComment } from './post-queries.ts';

let db: Database;
let workspaceId: string;
let accountId: string;
let holder: string;
let editor: string;
const NOW = new Date('2026-11-16T09:00:00Z');

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  workspaceId = org.workspaceIds[0] as string;
  holder = await createUser(db, 'titulaire');
  editor = await createUser(db, 'editeur');
  await addMember(db, workspaceId, holder, 'contributor');
  await addMember(db, workspaceId, editor, 'editor');
  accountId = await createAccount(db, workspaceId, { holder_user_id: holder, display_name: 'JP' });
});
afterAll(() => closeTestDatabase(db));

let slot = 0;
const newPost = (values: Parameters<typeof createPost>[3] = {}) => {
  slot += 1;
  return createPost(db, workspaceId, accountId, { scheduled_at: new Date(Date.UTC(2026, 10, 17 + slot, 11)), ...values });
};
const status = (postId: string) => asSystem(db, (trx) => trx.selectFrom('posts').select(['status', 'decided_by']).where('id', '=', postId).executeTakeFirstOrThrow());

describe('validation depuis l’e-mail (VAL-06, REC-14)', () => {
  it('ouvrir le lien ne valide rien (antivirus de messagerie) ; seul « Confirmer » valide', async () => {
    const postId = await newPost({ body: 'Texte prêt.' });
    const token = await createApprovalLink(db, postId, holder, NOW);
    for (let i = 0; i < 3; i += 1) expect(await previewApprovalLink(db, token, NOW)).toMatchObject({ pending: true, accountName: 'JP', body: 'Texte prêt.' });
    expect((await status(postId)).status).toBe('a_valider');

    expect(await confirmApprovalLink(db, token, NOW)).toMatchObject({ ok: true, departsNow: false });
    expect(await status(postId)).toEqual({ status: 'valide', decided_by: holder });
  });

  it('le lien ne sert qu’une fois : un double clic réussit sans rien refaire, un usage tardif est refusé (A2-20)', async () => {
    const postId = await newPost();
    const token = await createApprovalLink(db, postId, holder, NOW);
    expect(await confirmApprovalLink(db, token, NOW)).toMatchObject({ ok: true });
    expect(await confirmApprovalLink(db, token, new Date(NOW.getTime() + 2000))).toMatchObject({ ok: true });
    const transitions = await asSystem(db, (trx) => trx.selectFrom('post_status_history').select('to_status').where('post_id', '=', postId).where('to_status', '=', 'valide').execute());
    expect(transitions).toHaveLength(1);
    expect(await confirmApprovalLink(db, token, new Date(NOW.getTime() + 120_000))).toEqual({ ok: false, reason: 'lien_invalide' });
    expect(await previewApprovalLink(db, token, NOW)).toBeNull();
  });

  it('second clic entre la validation et la consommation du lien : succès, rien n’est refait (A2-20)', async () => {
    const postId = await newPost();
    const token = await createApprovalLink(db, postId, holder, NOW);
    await decidePost(db, holder, postId, { type: 'validate' }, NOW);
    expect(await confirmApprovalLink(db, token, new Date(NOW.getTime() + 500))).toMatchObject({ ok: true });
    const transitions = await asSystem(db, (trx) => trx.selectFrom('post_status_history').select('to_status').where('post_id', '=', postId).where('to_status', '=', 'valide').execute());
    expect(transitions).toHaveLength(1);
  });

  it('post validé par une autre personne : le lien répond « déjà traité »', async () => {
    const postId = await newPost();
    const token = await createApprovalLink(db, postId, holder, NOW);
    await asSystem(db, (trx) => trx.updateTable('posts').set({ status: 'valide', decided_by: editor, decided_at: NOW }).where('id', '=', postId).execute());
    expect(await confirmApprovalLink(db, token, new Date(NOW.getTime() + 500))).toEqual({ ok: false, reason: 'deja_traite' });
  });

  it('deux confirmations simultanées : une seule validation, deux succès (A2-20)', async () => {
    const postId = await newPost();
    const token = await createApprovalLink(db, postId, holder, NOW);
    const results = await Promise.all([confirmApprovalLink(db, token, NOW), confirmApprovalLink(db, token, NOW)]);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    const transitions = await asSystem(db, (trx) => trx.selectFrom('post_status_history').select('to_status').where('post_id', '=', postId).where('to_status', '=', 'valide').execute());
    expect(transitions).toHaveLength(1);
  });

  it('texte modifié depuis l’affichage : rien n’est validé, le lien reste utilisable sur la nouvelle version (A2-03)', async () => {
    const postId = await newPost({ body: 'Texte A, lu par le titulaire.' });
    const token = await createApprovalLink(db, postId, holder, NOW);
    const shown = await previewApprovalLink(db, token, NOW);
    await editPostText(db, editor, postId, 'Texte B, écrit par la communication.', NOW);
    expect(await confirmApprovalLink(db, token, NOW, shown?.contentStamp)).toEqual({ ok: false, reason: 'contenu_change' });
    expect((await status(postId)).status).toBe('a_valider');

    const reread = await previewApprovalLink(db, token, NOW);
    expect(reread?.body).toBe('Texte B, écrit par la communication.');
    expect(reread?.contentStamp).not.toBe(shown?.contentStamp);
    expect(await confirmApprovalLink(db, token, NOW, reread?.contentStamp)).toMatchObject({ ok: true });
    expect((await status(postId)).status).toBe('valide');
  });

  it('montre le premier commentaire, et un commentaire changé après l’affichage bloque la validation (A2-04)', async () => {
    const postId = await newPost({ first_comment: 'Le lien du guide' });
    const token = await createApprovalLink(db, postId, holder, NOW);
    const shown = await previewApprovalLink(db, token, NOW);
    expect(shown?.firstComment).toBe('Le lien du guide');
    await setFirstComment(db, editor, postId, 'Un autre lien', NOW);
    expect(await confirmApprovalLink(db, token, NOW, shown?.contentStamp)).toEqual({ ok: false, reason: 'contenu_change' });
    expect((await status(postId)).status).toBe('a_valider');
  });

  it('expire au créneau du post, et au plus tard 7 jours après l’envoi', async () => {
    const soon = await newPost();
    const soonToken = await createApprovalLink(db, soon, holder, NOW);
    const slotOf = (await asSystem(db, (trx) => trx.selectFrom('posts').select('scheduled_at').where('id', '=', soon).executeTakeFirstOrThrow())).scheduled_at;
    expect(await previewApprovalLink(db, soonToken, new Date(slotOf.getTime() + 1))).toBeNull();

    const far = await createPost(db, workspaceId, accountId, { scheduled_at: new Date('2027-01-15T11:00:00Z') });
    const farToken = await createApprovalLink(db, far, holder, NOW);
    const link = await asSystem(db, (trx) => trx.selectFrom('approval_links').select('expires_at').where('token_hash', '=', hashToken(farToken)).executeTakeFirstOrThrow());
    expect(link.expires_at.toISOString()).toBe('2026-11-23T09:00:00.000Z');
  });

  it('refuse la validation tant qu’un passage reste à compléter', async () => {
    const postId = await newPost({ body: 'Le [À COMPLÉTER : date].' });
    const token = await createApprovalLink(db, postId, holder, NOW);
    expect(await previewApprovalLink(db, token, NOW)).toMatchObject({ hasBlockingMarkers: true });
    expect(await confirmApprovalLink(db, token, NOW)).toEqual({ ok: false, reason: 'a_completer' });
    expect((await status(postId)).status).toBe('a_valider');
  });

  it('un post déjà traité par ailleurs : le lien n’a plus d’effet', async () => {
    const postId = await newPost({ status: 'valide' });
    const token = await createApprovalLink(db, postId, holder, NOW);
    expect(await previewApprovalLink(db, token, NOW)).toMatchObject({ pending: false });
    expect(await confirmApprovalLink(db, token, NOW)).toEqual({ ok: false, reason: 'deja_traite' });
  });

  it('valide sous l’identité du destinataire : un éditeur non délégué n’y gagne aucun droit', async () => {
    const postId = await newPost();
    const token = await createApprovalLink(db, postId, editor, NOW);
    expect(await confirmApprovalLink(db, token, NOW)).toEqual({ ok: false, reason: 'plus_autorise' });
    expect((await status(postId)).status).toBe('a_valider');
  });

  it('montre les visuels du post, et seulement ceux-là, tant que le lien vit', async () => {
    const postId = await newPost();
    const other = await newPost();
    const [asset, foreign] = await asSystem(db, async (trx) => {
      const add = async (id: string, key: string) => {
        const row = await trx.insertInto('media_assets').values({ workspace_id: workspaceId, kind: 'generated', ai_generated: true, storage_key: `${workspaceId}/${key}.png`, mime: 'image/png' }).returning('id').executeTakeFirstOrThrow();
        await trx.insertInto('post_media').values({ workspace_id: workspaceId, post_id: id, asset_id: row.id, position: 1 }).execute();
        return row.id;
      };
      return [await add(postId, 'lien-a'), await add(other, 'lien-b')];
    });
    const token = await createApprovalLink(db, postId, holder, NOW);
    expect((await previewApprovalLink(db, token, NOW))?.media).toEqual([expect.objectContaining({ assetId: asset, aiGenerated: true })]);
    expect(await approvalLinkMedia(db, token, asset as string, NOW)).toEqual({ storageKey: `${workspaceId}/lien-a.png`, mime: 'image/png' });
    expect(await approvalLinkMedia(db, token, foreign as string, NOW)).toBeNull();
    await confirmApprovalLink(db, token, NOW);
    expect(await approvalLinkMedia(db, token, asset as string, NOW)).toBeNull();
  });

  it('une personne qui n’est plus titulaire ni déléguée ne lit plus rien par le lien', async () => {
    const postId = await newPost({ body: 'Texte confidentiel.' });
    const token = await createApprovalLink(db, postId, editor, NOW);
    expect(await previewApprovalLink(db, token, NOW)).toBeNull();
  });

  it('un jeton inventé ou mal formé est refusé', async () => {
    expect(await previewApprovalLink(db, 'x'.repeat(43), NOW)).toBeNull();
    expect(await confirmApprovalLink(db, 'court', NOW)).toEqual({ ok: false, reason: 'lien_invalide' });
  });
});

describe('clics simultanés à l’échéance du lien (Y1-04)', () => {
  const VALIDATED = new Date(Date.UTC(2027, 2, 1, 11));
  const linkAt = async (minutes: number) => {
    const at = new Date(VALIDATED.getTime() + minutes * 3_600_000);
    const postId = await createPost(db, workspaceId, accountId, { scheduled_at: at });
    const token = await createApprovalLink(db, postId, holder, new Date(at.getTime() - 3_600_000));
    return { at, postId, token };
  };
  const validations = (postId: string) => asSystem(db, (trx) => trx.selectFrom('post_status_history').select('id').where('post_id', '=', postId).where('to_status', '=', 'valide').execute());

  it('le clic parti à temps est inscrit : le second, reçu après l’échéance, valide pour lui et les deux réussissent', async () => {
    const { at, postId, token } = await linkAt(0);
    const first = new Date(at.getTime() - 5);
    const second = new Date(at.getTime() + 5);
    await asSystem(db, (trx) => trx.updateTable('approval_links').set({ click_started_at: first }).where('token_hash', '=', hashToken(token)).execute());

    expect(await confirmApprovalLink(db, token, second)).toMatchObject({ ok: true });
    expect(await confirmApprovalLink(db, token, first)).toMatchObject({ ok: true });
    expect(await validations(postId)).toHaveLength(1);
    expect((await status(postId)).status).toBe('valide');
  });

  it('un refus pour échéance est définitif : un clic arrivé après lui ne valide plus', async () => {
    const { at, postId, token } = await linkAt(1);
    expect(await confirmApprovalLink(db, token, new Date(at.getTime() + 5))).toEqual({ ok: false, reason: 'lien_invalide' });
    expect(await confirmApprovalLink(db, token, new Date(at.getTime() - 5))).toEqual({ ok: false, reason: 'lien_invalide' });
    expect((await status(postId)).status).toBe('a_valider');
  });

  it('une tentative ancienne ne rouvre pas un lien échu', async () => {
    const { at, postId, token } = await linkAt(2);
    await asSystem(db, (trx) => trx.updateTable('approval_links').set({ click_started_at: new Date(at.getTime() - 600_000) }).where('token_hash', '=', hashToken(token)).execute());
    expect(await confirmApprovalLink(db, token, new Date(at.getTime() + 5))).toEqual({ ok: false, reason: 'lien_invalide' });
    expect((await status(postId)).status).toBe('a_valider');
  });

  it('en vraie concurrence : jamais « lien invalide » quand la validation a réussi', async () => {
    for (let hour = 3; hour < 19; hour += 1) {
      const { at, postId, token } = await linkAt(hour);
      const results = await Promise.all([confirmApprovalLink(db, token, new Date(at.getTime() + 1)), confirmApprovalLink(db, token, new Date(at.getTime() - 1))]);
      const validated = (await status(postId)).status === 'valide';
      expect(results.map((r) => r.ok)).toEqual([validated, validated]);
      expect(await validations(postId)).toHaveLength(validated ? 1 : 0);
    }
  });
});

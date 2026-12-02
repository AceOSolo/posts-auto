/**
 * X2-01, X2-11 : une image qui reprend le texte du post ne part pas si elle n'y correspond plus,
 * sauf si une personne qui décide l'a vue et gardée. X1-03 et X2-09 : gestes rattrapés.
 */
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approvalLinkMedia, confirmApprovalLink, createApprovalLink, previewApprovalLink } from './approval-links.ts';
import { REFUSAL_UNDO_SECONDS, decidePost, editPostText, retryPublicationOutcome, undoRefusal } from './post-actions.ts';
import { getPostDetail, listMyPosts } from './post-queries.ts';
import { needsVisualReview, visualReviewOf } from './visual-review.ts';

let db: Database;
let workspaceId: string;
let accountId: string;
let holder: string;
let delegate: string;
let editor: string;
const NOW = new Date('2026-11-16T09:00:00Z');

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  workspaceId = org.workspaceIds[0] as string;
  holder = await createUser(db, 'titulaire');
  delegate = await createUser(db, 'deleguee');
  editor = await createUser(db, 'editeur');
  await addMember(db, workspaceId, holder, 'contributor');
  await addMember(db, workspaceId, delegate, 'editor');
  await addMember(db, workspaceId, editor, 'editor');
  accountId = await createAccount(db, workspaceId, { holder_user_id: holder, display_name: 'JP' });
  await asSystem(db, (trx) => trx.insertInto('account_delegates').values({ account_id: accountId, workspace_id: workspaceId, user_id: delegate }).execute());
});
afterAll(() => closeTestDatabase(db));

let slot = 0;
const newPost = (values: Parameters<typeof createPost>[3] = {}) => {
  slot += 1;
  return createPost(db, workspaceId, accountId, { scheduled_at: new Date(Date.UTC(2026, 10, 17, 11) + slot * 7 * 86_400_000), ...values });
};
const row = (id: string) => asSystem(db, (trx) => trx.selectFrom('posts').selectAll().where('id', '=', id).executeTakeFirstOrThrow());

/** Un visuel rendu, tiré de la version courante du post. */
async function attachVisual(postId: string, issues: readonly { code: string; zone: string }[] = []): Promise<string> {
  return asSystem(db, async (trx) => {
    const asset = await trx
      .insertInto('media_assets')
      .values({ workspace_id: workspaceId, kind: 'rendered', storage_key: `${workspaceId}/v-${postId}.png`, mime: 'image/png', render_content: JSON.stringify({ title: 'n°7', bullets: [], issues }) })
      .returning('id')
      .executeTakeFirstOrThrow();
    const { current_version_id: version } = await trx.selectFrom('posts').select('current_version_id').where('id', '=', postId).executeTakeFirstOrThrow();
    await trx.insertInto('post_media').values({ workspace_id: workspaceId, post_id: postId, asset_id: asset.id, position: 1, visual_text_version_id: version }).execute();
    return asset.id;
  });
}

async function attachPhoto(postId: string): Promise<void> {
  await asSystem(db, async (trx) => {
    const asset = await trx.insertInto('media_assets').values({ workspace_id: workspaceId, kind: 'upload', storage_key: `${workspaceId}/p-${postId}.png`, mime: 'image/png' }).returning('id').executeTakeFirstOrThrow();
    await trx.insertInto('post_media').values({ workspace_id: workspaceId, post_id: postId, asset_id: asset.id, position: 1 }).execute();
  });
}

describe('le texte change, l’image reste à l’ancienne version (X2-01)', () => {
  it('valider est refusé tant que l’image n’est ni refaite ni gardée', async () => {
    const postId = await newPost({ body: 'Sujet n°7' });
    await attachVisual(postId);
    const outcome = await editPostText(db, holder, postId, 'Sujet n°70', NOW);
    expect(outcome.visualNeedsReview).toBe(true);

    await expect(decidePost(db, holder, postId, { type: 'validate' }, NOW)).rejects.toMatchObject({ code: 'visuel_a_revoir' });
    expect((await row(postId)).status).toBe('a_valider');
    expect((await getPostDetail(db, holder, postId, NOW)).visualReview).toEqual({ textChanged: true, issues: [] });
    expect((await listMyPosts(db, holder, NOW)).find((post) => post.id === postId)?.visualReview).toEqual({ textChanged: true, issues: [] });
  });

  it('« Garder cette image » vaut pour cette version du texte, et se trace', async () => {
    const postId = await newPost({ body: 'Sujet n°7' });
    await attachVisual(postId);
    await editPostText(db, holder, postId, 'Sujet n°70', NOW);
    expect(await decidePost(db, holder, postId, { type: 'validate', keepVisual: true }, NOW)).toMatchObject({ status: 'valide' });
    const history = await asSystem(db, (trx) => trx.selectFrom('post_status_history').select('reason').where('post_id', '=', postId).execute());
    expect(history.map((h) => h.reason)).toContain('Image gardée telle quelle après relecture');
    const audit = await asSystem(db, (trx) => trx.selectFrom('audit_log').select('actor_user_id').where('entity_id', '=', postId).where('action', '=', 'post.visuel_garde').execute());
    expect(audit).toEqual([{ actor_user_id: holder }]);

    // Une nouvelle correction relance la question.
    await editPostText(db, holder, postId, 'Sujet n°700', NOW);
    expect((await row(postId)).status).toBe('a_valider');
    expect(await asSystem(db, (trx) => needsVisualReview(trx, postId))).toBe(true);
  });

  it('un post validé corrigé par son titulaire repasse à valider : l’ensemble validé n’existe plus', async () => {
    const postId = await newPost({ status: 'valide', body: 'Sujet n°7' });
    await attachVisual(postId);
    expect(await editPostText(db, holder, postId, 'Sujet n°70', NOW)).toMatchObject({ status: 'a_valider', visualNeedsReview: true });
    const alerts = await asSystem(db, (trx) => trx.selectFrom('notifications').select('user_id').where('kind', '=', 'post_a_revalider').where(sql<string>`payload ->> 'postId'`, '=', postId).execute());
    expect(new Set(alerts.map((a) => a.user_id))).toEqual(new Set([delegate]));
  });

  it('un post en erreur corrigé repasse à valider : sa relance enverrait l’ancienne image', async () => {
    const postId = await newPost({ status: 'erreur', body: 'Sujet n°7', last_error: 'Panne' });
    await attachVisual(postId);
    expect(await editPostText(db, holder, postId, 'Sujet n°70', NOW)).toMatchObject({ status: 'a_valider' });
  });

  it('un post en erreur dont l’image est à revoir ne repart pas sur « Réessayer »', async () => {
    const postId = await newPost({ status: 'erreur', body: 'Sujet n°7', last_error: 'Panne', scheduled_at: new Date(NOW.getTime() - 60_000) });
    await attachVisual(postId);
    const { current_version_id: first } = await row(postId);
    await asSystem(db, async (trx) => {
      const version = await trx.insertInto('post_versions').values({ workspace_id: workspaceId, post_id: postId, revision: 2, body: 'Sujet n°70', author_kind: 'user', author_user_id: holder }).returning('id').executeTakeFirstOrThrow();
      await trx.updateTable('posts').set({ current_version_id: version.id }).where('id', '=', postId).execute();
    });
    expect(first).not.toBeNull();
    expect(await retryPublicationOutcome(db, holder, postId, NOW)).toMatchObject({ status: 'a_valider' });
  });

  it('un texte réenregistré à l’identique ne change rien', async () => {
    const postId = await newPost({ status: 'valide', body: 'Sujet n°7' });
    await attachVisual(postId);
    expect(await editPostText(db, holder, postId, 'Sujet n°7', NOW)).toMatchObject({ revision: 1, status: 'valide', visualNeedsReview: false });
  });

  it('une photo déposée ne reprend pas le texte : rien à revoir', async () => {
    const postId = await newPost({ body: 'Sujet n°7' });
    await attachPhoto(postId);
    await editPostText(db, holder, postId, 'Sujet n°70', NOW);
    expect(await decidePost(db, holder, postId, { type: 'validate' }, NOW)).toMatchObject({ status: 'valide' });
  });

  it('un nouveau visuel en préparation : ni validation ni « garder » avant qu’il soit prêt', async () => {
    const postId = await newPost({ body: 'Sujet n°7' });
    await attachVisual(postId);
    await editPostText(db, holder, postId, 'Sujet n°70', NOW);
    await asSystem(db, (trx) => trx.insertInto('visual_tasks').values({ post_id: postId, workspace_id: workspaceId, reason: 'redo', requested_by: holder }).execute());
    await expect(decidePost(db, holder, postId, { type: 'validate', keepVisual: true }, NOW)).rejects.toMatchObject({ code: 'visuel_en_preparation' });
  });

  it('un éditeur qui ne décide pas ne peut pas garder l’image à la place du titulaire', async () => {
    const postId = await newPost({ body: 'Sujet n°7' });
    await attachVisual(postId);
    await editPostText(db, editor, postId, 'Sujet n°70', NOW);
    await expect(decidePost(db, editor, postId, { type: 'validate', keepVisual: true }, NOW)).rejects.toThrow();
    expect(await asSystem(db, (trx) => needsVisualReview(trx, postId))).toBe(true);
  });
});

describe('le lien de validation par e-mail (X2-01)', () => {
  it('montre l’alerte, n’est pas consommé, et ne valide qu’avec « garder »', async () => {
    const postId = await newPost({ body: 'Sujet n°7' });
    const assetId = await attachVisual(postId);
    await editPostText(db, holder, postId, 'Sujet n°70', NOW);
    const token = await createApprovalLink(db, postId, holder, NOW);

    const preview = await previewApprovalLink(db, token, NOW);
    expect(preview).toMatchObject({ pending: true, visualReview: { textChanged: true, issues: [] }, visualPreparing: false });
    expect(await confirmApprovalLink(db, token, NOW, preview?.contentStamp)).toEqual({ ok: false, reason: 'visuel_a_revoir' });
    expect((await row(postId)).status).toBe('a_valider');
    expect(await approvalLinkMedia(db, token, assetId, NOW)).not.toBeNull();

    expect(await confirmApprovalLink(db, token, NOW, preview?.contentStamp, { keepVisual: true })).toMatchObject({ ok: true });
    expect((await row(postId)).status).toBe('valide');
  });
});

describe('un visuel signalé défectueux (X2-11)', () => {
  it('demande confirmation avant de valider, une seule fois pour ce texte', async () => {
    const postId = await newPost({ body: 'Sujet' });
    await attachVisual(postId, [{ code: 'empty_zone', zone: 'titre' }]);
    await expect(decidePost(db, holder, postId, { type: 'validate' }, NOW)).rejects.toMatchObject({ code: 'visuel_a_revoir' });
    expect((await getPostDetail(db, holder, postId, NOW)).visualReview).toEqual({ textChanged: false, issues: ['Zone « titre » restée vide'] });
    expect(await decidePost(db, holder, postId, { type: 'validate', keepVisual: true }, NOW)).toMatchObject({ status: 'valide' });
    expect(await asSystem(db, (trx) => needsVisualReview(trx, postId))).toBe(false);
  });

  it('la règle affichée et la règle en base disent la même chose', async () => {
    const base = { kind: 'rendered', textVersionId: 'v1', keptVersionId: null, visual: { issues: [] as string[] } };
    expect(visualReviewOf([base], 'v1')).toBeNull();
    expect(visualReviewOf([base], 'v2')).toEqual({ textChanged: true, issues: [] });
    expect(visualReviewOf([{ ...base, keptVersionId: 'v2' }], 'v2')).toBeNull();
    expect(visualReviewOf([{ ...base, visual: { issues: ['Coupé'] } }], 'v1')).toEqual({ textChanged: false, issues: ['Coupé'] });
    expect(visualReviewOf([{ ...base, kind: 'upload' }], 'v2')).toBeNull();

    const postId = await newPost({ body: 'Sujet' });
    await attachVisual(postId);
    expect(await asSystem(db, (trx) => needsVisualReview(trx, postId))).toBe(false);
    await asSystem(db, (trx) => trx.updateTable('post_media').set({ visual_text_version_id: null }).where('post_id', '=', postId).execute());
    expect(await asSystem(db, (trx) => needsVisualReview(trx, postId))).toBe(true);
    expect((await getPostDetail(db, holder, postId, NOW)).visualReview).toMatchObject({ textChanged: true });
  });
});

describe('second clic à l’échéance du lien (X1-03)', () => {
  it('le premier a validé juste avant l’échéance : le second reçoit le même succès', async () => {
    const at = new Date(Date.UTC(2026, 10, 18, 11));
    const postId = await newPost({ scheduled_at: at });
    const token = await createApprovalLink(db, postId, holder, new Date(at.getTime() - 3_600_000));
    const before = new Date(at.getTime() - 500);
    const after = new Date(at.getTime() + 500);
    await decidePost(db, holder, postId, { type: 'validate' }, before);
    expect(await confirmApprovalLink(db, token, after)).toMatchObject({ ok: true });
  });

  it('sans clic en cours, un lien échu reste invalide', async () => {
    const at = new Date(Date.UTC(2026, 10, 19, 11));
    const postId = await newPost({ scheduled_at: at });
    const token = await createApprovalLink(db, postId, holder, new Date(at.getTime() - 3_600_000));
    expect(await confirmApprovalLink(db, token, new Date(at.getTime() + 500))).toEqual({ ok: false, reason: 'lien_invalide' });
    expect((await row(postId)).status).toBe('a_valider');
  });

  it('une validation par quelqu’un d’autre ne passe pas pour un double clic', async () => {
    const at = new Date(Date.UTC(2026, 10, 20, 11));
    const postId = await newPost({ scheduled_at: at });
    const token = await createApprovalLink(db, postId, holder, new Date(at.getTime() - 3_600_000));
    await decidePost(db, delegate, postId, { type: 'validate' }, new Date(at.getTime() - 500));
    expect(await confirmApprovalLink(db, token, new Date(at.getTime() + 500))).toEqual({ ok: false, reason: 'lien_invalide' });
  });
});

describe('annuler un refus fait par erreur (X2-09)', () => {
  it('le post redevient à valider, avec son texte corrigé, et la reprise est retardée', async () => {
    const postId = await newPost({ body: 'Texte' });
    await editPostText(db, holder, postId, 'Texte corrigé', NOW);
    await decidePost(db, holder, postId, { type: 'refuse', reason: 'ton_inadapte' }, NOW);
    const refused = await row(postId);
    expect(refused.rework_retry_at?.getTime()).toBe(NOW.getTime() + REFUSAL_UNDO_SECONDS * 1000);
    expect((await getPostDetail(db, holder, postId, NOW)).canUndoRefusal).toBe(true);

    expect(await undoRefusal(db, holder, postId, NOW)).toBe('a_valider');
    expect(await row(postId)).toMatchObject({ status: 'a_valider', decided_by: null, decision_note: null, rework_retry_at: null });
    expect((await getPostDetail(db, holder, postId, NOW)).body).toBe('Texte corrigé');
  });

  it('impossible dès que la reprise a commencé', async () => {
    const postId = await newPost();
    await decidePost(db, holder, postId, { type: 'refuse', reason: 'ton_inadapte' }, NOW);
    await asSystem(db, (trx) => trx.updateTable('posts').set({ rework_lease_until: new Date(NOW.getTime() + 600_000) }).where('id', '=', postId).execute());
    expect((await getPostDetail(db, holder, postId, NOW)).canUndoRefusal).toBe(false);
    await expect(undoRefusal(db, holder, postId, NOW)).rejects.toMatchObject({ code: 'reprise_commencee' });
    expect((await row(postId)).status).toBe('refuse');
  });

  it('un délégué n’annule pas le refus du titulaire ; le titulaire peut annuler celui d’un délégué', async () => {
    const byHolder = await newPost();
    await decidePost(db, holder, byHolder, { type: 'refuse', reason: 'ton_inadapte' }, NOW);
    await expect(undoRefusal(db, delegate, byHolder, NOW)).rejects.toThrow();
    const byDelegate = await newPost();
    await decidePost(db, delegate, byDelegate, { type: 'refuse', reason: 'ton_inadapte' }, NOW);
    expect(await undoRefusal(db, holder, byDelegate, NOW)).toBe('a_valider');
  });

  it('son créneau a été repris entre-temps : il prend le suivant', async () => {
    const at = new Date(Date.UTC(2027, 5, 15, 10, 30));
    const postId = await newPost({ scheduled_at: at });
    await decidePost(db, holder, postId, { type: 'refuse', reason: 'ton_inadapte' }, NOW);
    await newPost({ scheduled_at: at });
    await undoRefusal(db, holder, postId, NOW);
    const after = await row(postId);
    expect(after.status).toBe('a_valider');
    expect(after.scheduled_at.getTime()).not.toBe(at.getTime());
  });
});

/**
 * Y1-01 : dès qu'un nouveau visuel est demandé sur un post validé, l'image écartée ne part plus,
 * par aucune voie, jusqu'à ce qu'une personne qui décide valide le nouveau visuel ou garde l'ancien.
 */
import { randomBytes } from 'node:crypto';
import { FakeModel, ModelError, type TextModel } from '@posts-auto/ai';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { FakeLinkedIn } from '@posts-auto/linkedin';
import { ConsoleMailer, confirmApprovalLink, createApprovalLink, decidePost, ensureGalleryTemplates, getPostDetail, listMyPosts, makeCarousel, previewApprovalLink, requestVisualRedo, retryPublicationOutcome, undoRefusal } from '@posts-auto/services';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryMediaStore } from '../media/media-store.ts';
import { runEmailDispatch } from '../notifications/email-dispatch.ts';
import { TokenCipher } from '../secrets/token-cipher.ts';
import { runAutoValidationTick } from '../validation/auto-validate.ts';
import { runVisualTick } from '../visuals/visual-job.ts';
import { runPublicationTick } from './publication.ts';

let db: Database;
const cipher = new TokenCipher(new Map([['k1', randomBytes(32)]]), 'k1');
const NOW = new Date('2026-11-17T09:00:00Z');
const SLOT = new Date('2026-11-17T11:00:00Z');
const after = (minutes: number) => new Date(SLOT.getTime() + minutes * 60_000);

beforeAll(async () => {
  db = await openTestDatabase();
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterAll(() => closeTestDatabase(db));
// La tâche des visuels prend les plus anciennes par lots : chaque test ne laisse que la sienne.
beforeEach(() => asSystem(db, (trx) => trx.deleteFrom('visual_tasks').execute()));

async function scene(mode: 'auto' | 'manual' = 'auto') {
  const org = await createOrganization(db);
  const workspaceId = org.workspaceIds[0] as string;
  const holder = await createUser(db, 'titulaire');
  const delegate = await createUser(db, 'deleguee');
  await addMember(db, workspaceId, holder, 'contributor');
  await addMember(db, workspaceId, delegate, 'contributor');
  const accountId = await createAccount(db, workspaceId, { holder_user_id: holder, status: 'connected', publish_mode: mode });
  const media = new MemoryMediaStore();
  const linkedin = new FakeLinkedIn();
  await asSystem(db, async (trx) => {
    await trx.insertInto('account_delegates').values({ account_id: accountId, workspace_id: workspaceId, user_id: delegate }).execute();
    await ensureGalleryTemplates(trx, workspaceId);
    await trx
      .insertInto('social_tokens')
      .values({ account_id: accountId, workspace_id: workspaceId, oauth_client_id: 'app-a', access_token_enc: cipher.encrypt(`TOKEN-${accountId}`, accountId), scopes: ['w_member_social'], expires_at: new Date('2027-02-01T00:00:00Z') })
      .execute();
  });

  const validatedPost = async (status: 'valide' | 'a_valider' = 'valide') => {
    const postId = await createPost(db, workspaceId, accountId, { status, scheduled_at: SLOT, body: 'Le chiffre est 7.' });
    const storageKey = `${workspaceId}/visuels/${postId}.png`;
    await media.write(storageKey, new Uint8Array([137, 80, 78, 71]));
    await asSystem(db, async (trx) => {
      const asset = await trx
        .insertInto('media_assets')
        .values({ workspace_id: workspaceId, kind: 'rendered', storage_key: storageKey, mime: 'image/png', render_content: JSON.stringify({ title: 'Le chiffre est 7', subtitle: null, bullets: ['Un', 'Deux'], signature: 'S', issues: [] }) })
        .returning('id')
        .executeTakeFirstOrThrow();
      const { current_version_id: version } = await trx.selectFrom('posts').select('current_version_id').where('id', '=', postId).executeTakeFirstOrThrow();
      await trx.insertInto('post_media').values({ workspace_id: workspaceId, post_id: postId, asset_id: asset.id, position: 1, visual_text_version_id: version }).execute();
    });
    return postId;
  };
  return { workspaceId, holder, delegate, accountId, media, linkedin, validatedPost, deps: (at: Date) => ({ db, linkedin, media, cipher, clock: () => at }) };
}

const row = (id: string) => asSystem(db, (trx) => trx.selectFrom('posts').selectAll().where('id', '=', id).executeTakeFirstOrThrow());
const task = (id: string) => asSystem(db, (trx) => trx.selectFrom('visual_tasks').selectAll().where('post_id', '=', id).executeTakeFirst());
const alerts = (id: string, cause: string) =>
  asSystem(db, (trx) =>
    trx.selectFrom('notifications').select(['user_id', 'channel']).where('kind', '=', 'post_a_revalider').where(sql<string>`payload ->> 'postId'`, '=', id).where(sql<string>`payload ->> 'cause'`, '=', cause).execute(),
  );
const manualMails = (mailer: ConsoleMailer, id: string) => mailer.sent.filter((mail) => mail.tag === 'publication_manuelle' && mail.text.includes(id));
const redo = (s: { holder: string }, id: string, at: Date = NOW) => requestVisualRedo(db, s.holder, id, { instruction: 'Mettre 70', photoMode: 'none', confirmRevalidation: true }, at);
/** Une panne d'IA à chaque essai, jusqu'à l'échec définitif de la tâche. */
async function failThreeTimes(s: { media: MemoryMediaStore }, id: string) {
  const broken = new FakeModel(() => {
    throw new Error('Panne du modèle');
  });
  for (const minutes of [0, 11, 22]) await runVisualTick({ db, model: broken, media: s.media, clock: () => new Date(NOW.getTime() + minutes * 60_000) });
  expect((await task(id))?.failed_at).not.toBeNull();
}

describe('la demande fait quitter l’état validé, dans sa transaction (Y1-01)', () => {
  it('dès la demande : à valider, tracé, l’autre décideur prévenu ; rien ne part au créneau', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);

    expect(await row(id)).toMatchObject({ status: 'a_valider', reminders_sent: [] });
    const history = await asSystem(db, (trx) => trx.selectFrom('post_status_history').select(['from_status', 'to_status', 'actor_user_id', 'reason']).where('post_id', '=', id).where('to_status', '=', 'a_valider').where('from_status', '=', 'valide').execute());
    expect(history).toEqual([{ from_status: 'valide', to_status: 'a_valider', actor_user_id: s.holder, reason: expect.stringContaining('image actuelle est écartée') }]);
    expect((await alerts(id, 'visuel_demande')).map((alert) => alert.user_id).sort()).toEqual([s.delegate, s.delegate].sort());

    await runPublicationTick(s.deps(after(1)));
    expect(s.linkedin.published).toHaveLength(0);
    expect((await row(id)).status).toBe('a_valider');
  });

  it('publication manuelle : aucun ordre de publier avec l’image écartée', async () => {
    const s = await scene('manual');
    const id = await s.validatedPost();
    await redo(s, id);
    await runPublicationTick(s.deps(after(1)));
    const mailer = new ConsoleMailer();
    await runEmailDispatch({ db, mailer, appUrl: 'https://app.test', media: s.media, clock: () => after(2) });
    expect(manualMails(mailer, id)).toHaveLength(0);
    expect((await row(id)).status).toBe('a_valider');
  });

  it('un e-mail manuel déjà en file ne part pas si une demande est ouverte', async () => {
    const s = await scene('manual');
    const id = await s.validatedPost();
    await runPublicationTick(s.deps(after(1)));
    expect((await row(id)).status).toBe('en_publication');
    await asSystem(db, (trx) => trx.insertInto('visual_tasks').values({ post_id: id, workspace_id: s.workspaceId, reason: 'redo', requested_by: s.holder }).execute());
    const mailer = new ConsoleMailer();
    await runEmailDispatch({ db, mailer, appUrl: 'https://app.test', media: s.media, clock: () => after(2) });
    expect(manualMails(mailer, id)).toHaveLength(0);
    expect(await row(id)).toMatchObject({ status: 'a_valider', published_manually: false, manual_send_id: null });
  });

  it('une tentative automatique en attente repasse par la règle', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await asSystem(db, async (trx) => {
      await trx.updateTable('posts').set({ status: 'en_publication', next_publish_attempt_at: after(0), publish_retries_left: 3 }).where('id', '=', id).execute();
      await trx.insertInto('visual_tasks').values({ post_id: id, workspace_id: s.workspaceId, reason: 'redo', requested_by: s.holder }).execute();
    });
    await runPublicationTick(s.deps(after(1)));
    expect(s.linkedin.published).toHaveLength(0);
    expect((await row(id)).status).toBe('a_valider');
  });

  it('« Réessayer » sur un post en erreur ne l’envoie pas avec l’image écartée', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await asSystem(db, async (trx) => {
      await trx.updateTable('posts').set({ status: 'erreur', last_error: 'Panne' }).where('id', '=', id).execute();
      await trx.insertInto('visual_tasks').values({ post_id: id, workspace_id: s.workspaceId, reason: 'redo', requested_by: s.holder }).execute();
    });
    expect(await retryPublicationOutcome(db, s.holder, id, after(1))).toMatchObject({ status: 'a_valider', outdatedVisual: true });
    await runPublicationTick(s.deps(after(2)));
    expect(s.linkedin.published).toHaveLength(0);
  });

  it('la validation automatique ne reprend pas un post dont le visuel est demandé', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await asSystem(db, (trx) => trx.insertInto('account_consents').values({ account_id: s.accountId, workspace_id: s.workspaceId, user_id: s.holder, kind: 'auto_validate', text_version: 'test' }).execute());
    await redo(s, id);
    expect((await runAutoValidationTick({ db, clock: () => NOW })).validated).not.toContain(id);
    expect((await row(id)).status).toBe('a_valider');
  });

  it('un lien de validation déjà envoyé ne valide pas pendant la préparation', async () => {
    const s = await scene();
    const id = await s.validatedPost('a_valider');
    const token = await createApprovalLink(db, id, s.delegate, NOW);
    await decidePost(db, s.holder, id, { type: 'validate' }, NOW);
    await redo(s, id);

    const preview = await previewApprovalLink(db, token, NOW);
    expect(preview).toMatchObject({ pending: true, visualPreparing: true, visualFailed: false });
    expect(await confirmApprovalLink(db, token, NOW, preview?.contentStamp)).toEqual({ ok: false, reason: 'visuel_a_revoir' });
    expect(await confirmApprovalLink(db, token, NOW, preview?.contentStamp, { keepVisual: true })).toEqual({ ok: false, reason: 'visuel_a_revoir' });
    expect((await row(id)).status).toBe('a_valider');
  });

  it('le carrousel suit la même règle : la validation tombe avant la composition, même si elle échoue', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    const failing = { read: (key: string) => s.media.read(key), write: () => Promise.reject(new Error('Disque plein')) };
    await expect(makeCarousel(db, failing, s.holder, id, NOW, { confirmRevalidation: true })).rejects.toThrow('Disque plein');
    expect((await row(id)).status).toBe('a_valider');
    await runPublicationTick(s.deps(after(1)));
    expect(s.linkedin.published).toHaveLength(0);
  });
});

describe('annuler un refus rend l’état d’avant (Z1-02)', () => {
  const assetOf = async (id: string) => (await asSystem(db, (trx) => trx.selectFrom('post_media').select('asset_id').where('post_id', '=', id).executeTakeFirstOrThrow())).asset_id;
  const refuse = (s: { holder: string }, id: string) => decidePost(db, s.holder, id, { type: 'refuse', reason: 'mauvais_moment' }, NOW);

  it('la demande survit au passage de la tâche : un simple « Valider » reste refusé', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    const before = await assetOf(id);
    await redo(s, id);
    await refuse(s, id);
    const model = new FakeModel();
    expect((await runVisualTick({ db, model, media: s.media, clock: () => NOW })).done).not.toContain(id);
    expect(model.calls).toHaveLength(0);
    expect(await task(id)).toMatchObject({ attempts: 0, failed_at: null, from_validated: true, instruction: 'Mettre 70' });

    expect(await undoRefusal(db, s.holder, id, NOW)).toBe('a_valider');
    expect(await task(id)).toBeDefined();
    await expect(decidePost(db, s.holder, id, { type: 'validate' }, NOW)).rejects.toMatchObject({ code: 'visuel_en_preparation' });
    await runPublicationTick(s.deps(after(1)));
    expect(s.linkedin.published).toHaveLength(0);

    // La préparation reprend là où elle en était : c'est la nouvelle image qui part.
    expect((await runVisualTick({ db, model: new FakeModel(), media: s.media, clock: () => NOW })).done).toContain(id);
    expect(await assetOf(id)).not.toBe(before);
    await decidePost(db, s.holder, id, { type: 'validate' }, NOW);
    await runPublicationTick(s.deps(after(2)));
    expect(s.linkedin.published).toHaveLength(1);
  });

  it('refus pendant la préparation : le rendu est perdu, la demande reste', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    const before = await assetOf(id);
    await redo(s, id);
    const inner = new FakeModel();
    let refused = false;
    const model: TextModel = {
      provider: inner.provider,
      model: inner.model,
      call: async (request) => {
        if (!refused) {
          refused = true;
          await refuse(s, id);
        }
        return inner.call(request);
      },
    };
    expect((await runVisualTick({ db, model, media: s.media, clock: () => NOW })).dropped).toContain(id);
    expect((await row(id)).status).toBe('refuse');
    expect(await task(id)).toMatchObject({ attempts: 0, lease_until: null });
    expect(await assetOf(id)).toBe(before);
    await undoRefusal(db, s.holder, id, NOW);
    await expect(decidePost(db, s.holder, id, { type: 'validate' }, NOW)).rejects.toMatchObject({ code: 'visuel_en_preparation' });
  });

  it('demande en échec, refus puis annulation : il faut toujours garder l’image ou réessayer', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    await failThreeTimes(s, id);
    await refuse(s, id);
    await runVisualTick({ db, model: new FakeModel(), media: s.media, clock: () => NOW });
    await undoRefusal(db, s.holder, id, NOW);
    expect((await task(id))?.failed_at).not.toBeNull();
    await expect(decidePost(db, s.holder, id, { type: 'validate' }, NOW)).rejects.toMatchObject({ code: 'visuel_a_revoir' });
    expect(await decidePost(db, s.holder, id, { type: 'validate', keepVisual: true }, NOW)).toMatchObject({ status: 'valide' });
  });

  it('un post abandonné puis réactivé garde aussi sa demande', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    await asSystem(db, (trx) => trx.updateTable('posts').set({ status: 'abandonne' }).where('id', '=', id).execute());
    await runVisualTick({ db, model: new FakeModel(), media: s.media, clock: () => NOW });
    expect(await task(id)).toBeDefined();
  });

  it('un post parti ou remplacé clôt la demande', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    await asSystem(db, (trx) => trx.updateTable('posts').set({ status: 'remplace' }).where('id', '=', id).execute());
    expect((await runVisualTick({ db, model: new FakeModel(), media: s.media, clock: () => NOW })).dropped).toContain(id);
    expect(await task(id)).toBeUndefined();
  });
});

describe('IA suspendue : la personne garde la main (Z1-03)', () => {
  const later = new Date(NOW.getTime() + 60_000);
  const hold = () => asSystem(db, (trx) => trx.insertInto('ai_service_hold').values({ id: 1, reason: 'quota', detail: 'plafond', since: NOW, until: new Date(NOW.getTime() + 3_600_000) }).onConflict((oc) => oc.column('id').doUpdateSet({ until: new Date(NOW.getTime() + 3_600_000) })).execute());
  const lift = () => asSystem(db, (trx) => trx.deleteFrom('ai_service_hold').execute());
  afterEach(lift);

  it('l’écran dit la situation, « Valider » seul reste refusé, rien ne part', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    await hold();
    await runVisualTick({ db, model: new FakeModel(), media: s.media, clock: () => NOW });
    expect((await getPostDetail(db, s.holder, id, later)).visualTask).toMatchObject({ status: 'held', instruction: 'Mettre 70' });
    expect((await listMyPosts(db, s.holder, later)).find((post) => post.id === id)?.visualRequest).toBe('held');
    await expect(decidePost(db, s.holder, id, { type: 'validate' }, later)).rejects.toMatchObject({ code: 'visuel_a_revoir' });
    await runPublicationTick(s.deps(after(1)));
    expect(s.linkedin.published).toHaveLength(0);
    expect((await row(id)).status).toBe('a_valider');
  });

  it('« Garder l’image » clôt la demande et la décision est tracée', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    await hold();
    await runVisualTick({ db, model: new FakeModel(), media: s.media, clock: () => NOW });
    expect(await decidePost(db, s.delegate, id, { type: 'validate', keepVisual: true }, later)).toMatchObject({ status: 'valide' });
    expect(await task(id)).toBeUndefined();
    const kept = await asSystem(db, (trx) => trx.selectFrom('audit_log').select('actor_user_id').where('entity_id', '=', id).where('action', '=', 'post.visuel_garde').execute());
    expect(kept).toEqual([{ actor_user_id: s.delegate }]);
    await runPublicationTick(s.deps(after(1)));
    expect(s.linkedin.published).toHaveLength(1);
  });

  it('par le lien e-mail aussi', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    await hold();
    await runVisualTick({ db, model: new FakeModel(), media: s.media, clock: () => NOW });
    const token = await createApprovalLink(db, id, s.holder, NOW);
    const preview = await previewApprovalLink(db, token, later);
    expect(preview).toMatchObject({ visualHeld: true, visualPreparing: false, visualFailed: false });
    expect(await confirmApprovalLink(db, token, later, preview?.contentStamp)).toEqual({ ok: false, reason: 'visuel_a_revoir' });
    expect(await confirmApprovalLink(db, token, later, preview?.contentStamp, { keepVisual: true })).toMatchObject({ ok: true });
    expect((await row(id)).status).toBe('valide');
  });

  it('une panne constatée pendant la préparation suspend aussitôt la demande', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    const capped = new FakeModel(() => {
      throw new ModelError('quota', 'Plafond de dépenses atteint');
    });
    expect((await runVisualTick({ db, model: capped, media: s.media, clock: () => NOW })).retrying).toContain(id);
    expect((await getPostDetail(db, s.holder, id, later)).visualTask?.status).toBe('held');
    expect((await task(id))?.attempts).toBe(0);
  });

  it('à la levée, la préparation reprend seule et la validation attend de nouveau le visuel', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    await hold();
    await runVisualTick({ db, model: new FakeModel(), media: s.media, clock: () => NOW });
    await lift();
    expect((await runVisualTick({ db, model: new FakeModel(), media: s.media, clock: () => later })).done).toContain(id);
    expect(await task(id)).toBeUndefined();
    expect((await row(id)).status).toBe('a_valider');
  });

  it('hors suspension, une demande en préparation ne se garde pas', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    await expect(decidePost(db, s.holder, id, { type: 'validate', keepVisual: true }, NOW)).rejects.toMatchObject({ code: 'visuel_en_preparation' });
  });

  it('essai terminé : la demande est suspendue et l’image peut être gardée', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    const { org_id: orgId } = await asSystem(db, (trx) => trx.selectFrom('workspaces').select('org_id').where('id', '=', s.workspaceId).executeTakeFirstOrThrow());
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: new Date(NOW.getTime() - 86_400_000) }).where('id', '=', orgId).execute());
    await runVisualTick({ db, model: new FakeModel(), media: s.media, clock: () => NOW });
    expect((await getPostDetail(db, s.holder, id, later)).visualTask?.status).toBe('held');
    expect(await decidePost(db, s.holder, id, { type: 'validate', keepVisual: true }, later)).toMatchObject({ status: 'valide' });
  });
});

describe('l’issue de la préparation (Y1-01)', () => {
  it('visuel prêt : ceux qui décident sont prévenus et une nouvelle validation fait partir la nouvelle image', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    const before = (await asSystem(db, (trx) => trx.selectFrom('post_media').select('asset_id').where('post_id', '=', id).executeTakeFirstOrThrow())).asset_id;
    await redo(s, id);
    expect((await runVisualTick({ db, model: new FakeModel(), media: s.media, clock: () => NOW })).done).toContain(id);

    expect(await task(id)).toBeUndefined();
    expect(new Set((await alerts(id, 'visuel')).map((alert) => alert.user_id))).toEqual(new Set([s.holder, s.delegate]));
    expect((await row(id)).status).toBe('a_valider');
    const current = (await asSystem(db, (trx) => trx.selectFrom('post_media').select('asset_id').where('post_id', '=', id).executeTakeFirstOrThrow())).asset_id;
    expect(current).not.toBe(before);

    await decidePost(db, s.holder, id, { type: 'validate' }, NOW);
    await runPublicationTick(s.deps(after(1)));
    expect(s.linkedin.published).toHaveLength(1);
  });

  it('échec : l’ancienne image ne part pas, le décideur est prévenu, et « valider » seul reste refusé', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    await failThreeTimes(s, id);

    expect(new Set((await alerts(id, 'visuel_echec')).map((alert) => alert.user_id))).toEqual(new Set([s.holder, s.delegate]));
    await expect(decidePost(db, s.holder, id, { type: 'validate' }, NOW)).rejects.toMatchObject({ code: 'visuel_a_revoir' });
    await runPublicationTick(s.deps(after(1)));
    expect(s.linkedin.published).toHaveLength(0);
    expect((await row(id)).status).toBe('a_valider');
  });

  it('échec puis « garder cette image » : la demande est close, tracée, et l’image part', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    await failThreeTimes(s, id);

    expect(await decidePost(db, s.delegate, id, { type: 'validate', keepVisual: true }, NOW)).toMatchObject({ status: 'valide' });
    expect(await task(id)).toBeUndefined();
    const kept = await asSystem(db, (trx) => trx.selectFrom('audit_log').select('actor_user_id').where('entity_id', '=', id).where('action', '=', 'post.visuel_garde').execute());
    expect(kept).toEqual([{ actor_user_id: s.delegate }]);
    await runPublicationTick(s.deps(after(1)));
    expect(s.linkedin.published).toHaveLength(1);
  });

  it('échec puis « réessayer » : la demande repart et garde la mémoire de la validation annulée', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    await failThreeTimes(s, id);
    await requestVisualRedo(db, s.holder, id, { instruction: 'Mettre 70', photoMode: 'none' }, new Date(NOW.getTime() + 3_600_000));
    expect(await task(id)).toMatchObject({ failed_at: null, attempts: 0, from_validated: true });
    expect((await runVisualTick({ db, model: new FakeModel(), media: s.media, clock: () => new Date(NOW.getTime() + 3_600_000) })).done).toContain(id);
    expect((await alerts(id, 'visuel')).length).toBeGreaterThan(0);
  });

  it('par le lien e-mail aussi : après un échec, seul « garder » valide', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    await failThreeTimes(s, id);
    const token = await createApprovalLink(db, id, s.holder, NOW);
    const preview = await previewApprovalLink(db, token, NOW);
    expect(preview).toMatchObject({ visualPreparing: false, visualFailed: true });
    expect(await confirmApprovalLink(db, token, NOW, preview?.contentStamp)).toEqual({ ok: false, reason: 'visuel_a_revoir' });
    expect(await confirmApprovalLink(db, token, NOW, preview?.contentStamp, { keepVisual: true })).toMatchObject({ ok: true });
    expect(await task(id)).toBeUndefined();
    expect((await row(id)).status).toBe('valide');
  });

  it('une demande relancée pendant un essai en panne : cet échec ne la marque pas', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    const relaunched = new Date(NOW.getTime() + 60_000);
    for (const error of [new Error('Panne du modèle'), new ModelError('quota', 'Plafond de dépenses atteint')]) {
      const model = new FakeModel(() => {
        throw error;
      });
      const call = model.call.bind(model);
      model.call = (async (...args: Parameters<typeof call>) => {
        await asSystem(db, (trx) => trx.updateTable('visual_tasks').set({ created_at: relaunched, attempts: 0, lease_until: null, error: null }).where('post_id', '=', id).execute());
        return call(...args);
      }) as typeof model.call;
      expect((await runVisualTick({ db, model, media: s.media, clock: () => NOW })).dropped).toContain(id);
      expect(await task(id)).toMatchObject({ attempts: 0, failed_at: null, error: null });
      await asSystem(db, (trx) => trx.updateTable('visual_tasks').set({ created_at: NOW }).where('post_id', '=', id).execute());
    }
    expect(await alerts(id, 'visuel_echec')).toEqual([]);
  });

  it('une demande relancée pendant la préparation : le résultat de l’ancienne n’est pas posé', async () => {
    const s = await scene();
    const id = await s.validatedPost();
    await redo(s, id);
    const before = (await asSystem(db, (trx) => trx.selectFrom('post_media').select('asset_id').where('post_id', '=', id).executeTakeFirstOrThrow())).asset_id;
    const model = new FakeModel();
    const call = model.call.bind(model);
    model.call = (async (...args: Parameters<typeof call>) => {
      await asSystem(db, (trx) => trx.updateTable('visual_tasks').set({ created_at: new Date(NOW.getTime() + 60_000), instruction: 'Une autre consigne', lease_until: null }).where('post_id', '=', id).execute());
      return call(...args);
    }) as typeof model.call;
    const report = await runVisualTick({ db, model, media: s.media, clock: () => NOW });
    expect(report.dropped).toContain(id);
    expect(await task(id)).toMatchObject({ instruction: 'Une autre consigne' });
    expect((await asSystem(db, (trx) => trx.selectFrom('post_media').select('asset_id').where('post_id', '=', id).executeTakeFirstOrThrow())).asset_id).toBe(before);
  });
});

/**
 * File de publication sur une vraie base, avec un faux LinkedIn et une horloge contrôlée.
 * Couvre REC-05, REC-06, REC-08 et la garantie « jamais de double publication ».
 */
import { randomBytes } from 'node:crypto';
import { type Database, asSystem } from '@posts-auto/db';
import {
  addMember,
  closeTestDatabase,
  createAccount,
  createOrganization,
  createPost,
  createUser,
  openTestDatabase,
} from '@posts-auto/db/testing';
import { FakeLinkedIn, LinkedInError, MEDIA_PROCESSING_CODE, type PublishRequest, linkedInFailures } from '@posts-auto/linkedin';
import { ConsoleMailer, MailError, type Mailer, retryPublication } from '@posts-auto/services';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runTokenCheck } from '../accounts/token-check.ts';
import { MemoryMediaStore } from '../media/media-store.ts';
import { runEmailDispatch } from '../notifications/email-dispatch.ts';
import { TokenCipher } from '../secrets/token-cipher.ts';
import { type PublicationDeps, RETRY_DELAYS_MINUTES, runPublicationTick } from './publication.ts';

let db: Database;
const cipher = new TokenCipher(new Map([['k1', randomBytes(32)]]), 'k1');

beforeAll(async () => {
  db = await openTestDatabase();
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterAll(() => closeTestDatabase(db));

// Mardi 17 novembre 2026, 12h00 à Paris = 11:00 UTC.
const NOON = new Date('2026-11-17T11:00:00Z');
const minutes = (n: number) => new Date(NOON.getTime() + n * 60_000);

interface Scene {
  readonly workspaceId: string;
  readonly orgId: string;
  readonly accountId: string;
  readonly holderId: string;
  readonly adminId: string;
  readonly linkedin: FakeLinkedIn;
  readonly media: MemoryMediaStore;
  readonly deps: (now: () => Date) => PublicationDeps;
}

/** Un espace, un compte LinkedIn connecté (jeton chiffré), son titulaire et un admin. */
async function scene(accountStatus: 'connected' | 'expired' = 'connected'): Promise<Scene> {
  const org = await createOrganization(db);
  const workspaceId = org.workspaceIds[0] as string;
  const holderId = await createUser(db, 'titulaire');
  const adminId = await createUser(db, 'admin');
  await addMember(db, workspaceId, holderId, 'contributor');
  await addMember(db, workspaceId, adminId, 'admin');
  const accountId = await createAccount(db, workspaceId, { holder_user_id: holderId, status: accountStatus });
  await asSystem(db, (trx) =>
    trx
      .insertInto('social_tokens')
      .values({
        account_id: accountId,
        workspace_id: workspaceId,
        oauth_client_id: 'app-a',
        access_token_enc: cipher.encrypt(`TOKEN-${accountId}`, accountId),
        scopes: ['w_member_social'],
        expires_at: minutes(60 * 24 * 50),
      })
      .execute(),
  );
  const linkedin = new FakeLinkedIn();
  const media = new MemoryMediaStore();
  return {
    workspaceId,
    orgId: org.orgId,
    accountId,
    holderId,
    adminId,
    linkedin,
    media,
    deps: (now) => ({ db, linkedin, media, cipher, clock: now }),
  };
}

async function validatedPost(s: Scene, values: Parameters<typeof createPost>[3] = {}): Promise<string> {
  return createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON, ...values });
}

/** Ajoute des photos au post ; `order` donne la position de chaque photo (REC-05). */
async function attachPhotos(s: Scene, postId: string, order: number[]): Promise<void> {
  await asSystem(db, async (trx) => {
    for (const [index, position] of order.entries()) {
      const key = `${s.workspaceId}/${postId}/photo-${index + 1}.png`;
      await s.media.write(key, new Uint8Array([index + 1]));
      const asset = await trx
        .insertInto('media_assets')
        .values({ workspace_id: s.workspaceId, kind: 'upload', storage_key: key, mime: 'image/png' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('post_media')
        .values({ workspace_id: s.workspaceId, post_id: postId, asset_id: asset.id, position, alt_text: `Photo ${index + 1}` })
        .execute();
    }
  });
}

async function postRow(id: string) {
  return asSystem(db, (trx) => trx.selectFrom('posts').selectAll().where('id', '=', id).executeTakeFirstOrThrow());
}

/** La base est partagée entre les tests : un post en reprise ne doit pas repartir dans le suivant. */
const endRecovery = (postId: string) =>
  asSystem(db, (trx) => trx.updateTable('posts').set({ next_publish_attempt_at: null, publish_resume_until: null }).where('id', '=', postId).execute());

async function notificationsOf(postId: string, kind: string) {
  return asSystem(db, (trx) =>
    trx
      .selectFrom('notifications')
      .select(['user_id', 'channel'])
      .where('kind', '=', kind)
      .where(sql<string>`payload ->> 'postId'`, '=', postId)
      .execute(),
  );
}

describe('publication nominale', () => {
  it('publie à l’heure, avec les photos dans l’ordre choisi, et enregistre le lien (REC-05)', async () => {
    const s = await scene();
    const postId = await validatedPost(s, { body: 'Bonne nouvelle (enfin) !' });
    await attachPhotos(s, postId, [2, 3, 1]); // photo-3 en couverture, puis photo-1, puis photo-2

    const before = await runPublicationTick(s.deps(() => minutes(-1)));
    expect(before.started).not.toContain(postId);

    const report = await runPublicationTick(s.deps(() => minutes(0.5)));
    expect(report.started).toContain(postId);
    expect(report.published).toContain(postId);

    expect(s.linkedin.published).toHaveLength(1);
    const sent = s.linkedin.published[0];
    expect(sent?.accessToken).toBe(`TOKEN-${s.accountId}`);
    expect(sent?.request.text).toBe('Bonne nouvelle (enfin) !');
    expect(sent?.request.images.map((image) => image.bytes[0])).toEqual([3, 1, 2]);
    expect(sent?.request.images.map((image) => image.altText)).toEqual(['Photo 3', 'Photo 1', 'Photo 2']);

    const row = await postRow(postId);
    expect(row).toMatchObject({ status: 'publie', external_post_urn: sent?.postUrn, external_post_url: sent?.url, publish_lease_until: null });
    expect(row.published_at?.toISOString()).toBe(minutes(0.5).toISOString());

    const history = await asSystem(db, (trx) =>
      trx.selectFrom('post_status_history').select(['from_status', 'to_status']).where('post_id', '=', postId).orderBy('id').execute(),
    );
    expect(history).toEqual([
      { from_status: 'valide', to_status: 'en_publication' },
      { from_status: 'en_publication', to_status: 'publie' },
    ]);
    expect(await notificationsOf(postId, 'post_publie')).toEqual([{ user_id: s.holderId, channel: 'in_app' }]);
  });

  it('ne publie jamais deux fois, même avec deux processus en parallèle (PUB-03)', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    await Promise.all([runPublicationTick(s.deps(() => minutes(1))), runPublicationTick(s.deps(() => minutes(1)))]);
    await runPublicationTick(s.deps(() => minutes(60)));
    expect(s.linkedin.published).toHaveLength(1);
    expect((await postRow(postId)).status).toBe('publie');
  });
});

describe('pannes de LinkedIn (PUB-04, REC-08)', () => {
  it('coupure : 3 nouvelles tentatives à 1, 5 et 15 minutes, puis erreur, alerte, aucun doublon', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    s.linkedin.failNext(...Array.from({ length: 4 }, linkedInFailures.connectionRefused));

    const tick = (at: number) => runPublicationTick(s.deps(() => minutes(at)));
    expect((await tick(0)).retryScheduled).toContain(postId); // tentative 1
    expect((await tick(0.5)).retryScheduled).not.toContain(postId); // trop tôt
    expect((await tick(1)).retryScheduled).toContain(postId); // tentative 2
    expect((await tick(5.9)).retryScheduled).not.toContain(postId);
    expect((await tick(6)).retryScheduled).toContain(postId); // tentative 3
    expect((await tick(21)).failed).toContain(postId); // tentative 4 : erreur

    expect(s.linkedin.published).toHaveLength(0);
    const row = await postRow(postId);
    expect(row.status).toBe('erreur');
    expect(row.last_error).toMatch(/injoignable/);
    const attempts = await asSystem(db, (trx) =>
      trx.selectFrom('publish_attempts').select(['attempt', 'outcome']).where('post_id', '=', postId).orderBy('attempt').execute(),
    );
    expect(attempts).toEqual([1, 2, 3, 4].map((attempt) => ({ attempt, outcome: 'not_created' })));
    const alerts = await notificationsOf(postId, 'publication_erreur');
    expect(new Set(alerts.map((a) => a.user_id))).toEqual(new Set([s.holderId, s.adminId, (await orgOwner(s.orgId))]));
    expect(new Set(alerts.map((a) => a.channel))).toEqual(new Set(['email', 'in_app']));
    await endRecovery(postId);
  });

  it('se rétablit après un échec passager et publie une seule fois', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    s.linkedin.failNext(linkedInFailures.serviceUnavailable());
    await runPublicationTick(s.deps(() => minutes(0)));
    const report = await runPublicationTick(s.deps(() => minutes(1)));
    expect(report.published).toContain(postId);
    expect(s.linkedin.published).toHaveLength(1);
  });

  it('issue incertaine (post créé, réponse perdue) : erreur, jamais de nouvel essai automatique', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    s.linkedin.failNext(linkedInFailures.createdThenLost());
    const report = await runPublicationTick(s.deps(() => minutes(0)));
    expect(report.uncertain).toContain(postId);
    for (const at of [1, 6, 21, 120]) await runPublicationTick(s.deps(() => minutes(at)));
    expect(s.linkedin.published).toHaveLength(1); // le seul envoi, celui dont la réponse s'est perdue
    const row = await postRow(postId);
    expect(row.status).toBe('erreur');
    expect(row.last_error).toMatch(/Vérifiez sur LinkedIn avant de réessayer/);
  });

  it('jeton révoqué : erreur immédiate, compte marqué expiré pour bloquer ses autres posts', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    s.linkedin.failNext(linkedInFailures.tokenRevoked());
    expect((await runPublicationTick(s.deps(() => minutes(0)))).failed).toContain(postId);
    expect((await postRow(postId)).last_error).toMatch(/reconnectez le compte/);
    const account = await asSystem(db, (trx) =>
      trx.selectFrom('social_accounts').select('status').where('id', '=', s.accountId).executeTakeFirstOrThrow(),
    );
    expect(account.status).toBe('expired');
  });

  it('envoi interrompu (processus arrêté en pleine publication) : issue incertaine à l’expiration du verrou', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    // État laissé par un processus mort : en cours d'envoi, tentative non terminée, verrou expiré.
    await asSystem(db, async (trx) => {
      await trx
        .updateTable('posts')
        .set({ status: 'en_publication', publish_lease_until: minutes(-1), next_publish_attempt_at: null })
        .where('id', '=', postId)
        .execute();
      await trx
        .insertInto('publish_attempts')
        .values({ workspace_id: s.workspaceId, post_id: postId, attempt: 1, idempotency_key: `${postId}:1`, started_at: minutes(-16) })
        .execute();
    });
    const report = await runPublicationTick(s.deps(() => minutes(0)));
    expect(report.uncertain).toContain(postId);
    expect(s.linkedin.published).toHaveLength(0);
    expect((await postRow(postId)).status).toBe('erreur');
  });

  it('jeton absent : erreur sans appel à LinkedIn', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    await asSystem(db, (trx) => trx.deleteFrom('social_tokens').where('account_id', '=', s.accountId).execute());
    expect((await runPublicationTick(s.deps(() => minutes(0)))).failed).toContain(postId);
    expect(s.linkedin.published).toHaveLength(0);
  });
});

describe('conditions de départ (RÈG-05, RÈG-06, RÈG-11, RÈG-22, FAC-06)', () => {
  it('un marqueur bloquant réapparu renvoie le post en validation', async () => {
    const s = await scene();
    const postId = await validatedPost(s, { body: 'Rendez-vous le [À COMPLÉTER : date].' });
    expect((await runPublicationTick(s.deps(() => minutes(0)))).withdrawn).toContain(postId);
    expect((await postRow(postId)).status).toBe('a_valider');
    expect(s.linkedin.published).toHaveLength(0);
  });

  it('compte déconnecté : le post reste validé et ne part pas (RÈG-22)', async () => {
    const s = await scene('expired');
    const postId = await validatedPost(s);
    const report = await runPublicationTick(s.deps(() => minutes(0)));
    expect(report.started).not.toContain(postId);
    expect((await postRow(postId)).status).toBe('valide');
  });

  it('abonnement suspendu : rien ne part (FAC-06)', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ status: 'suspended' }).where('id', '=', s.orgId).execute());
    await runPublicationTick(s.deps(() => minutes(0)));
    expect((await postRow(postId)).status).toBe('valide');
  });

  it('validé la semaine précédente : prend un nouveau créneau au lieu de partir aussitôt (RÈG-06)', async () => {
    const s = await scene();
    const postId = await validatedPost(s, { scheduled_at: minutes(-7 * 24 * 60), week_start: '2026-11-09' });
    const report = await runPublicationTick(s.deps(() => minutes(10))); // mardi 12h10
    expect(report.moved).toContain(postId);
    const row = await postRow(postId);
    expect(row.status).toBe('valide');
    expect(row.scheduled_at.toISOString()).toBe(minutes(30).toISOString()); // 12h30, grille de 30 min
    expect(row.week_start).toBe('2026-11-16');
  });

  it('événement passé : abandon plutôt qu’une publication hors de propos (RÈG-11)', async () => {
    const s = await scene();
    const postId = await validatedPost(s, { must_publish_by: minutes(-1) });
    expect((await runPublicationTick(s.deps(() => minutes(0)))).abandoned).toContain(postId);
    expect((await postRow(postId)).status).toBe('abandonne');
  });
});

async function orgOwner(orgId: string): Promise<string> {
  const row = await asSystem(db, (trx) =>
    trx.selectFrom('org_members').select('user_id').where('org_id', '=', orgId).where('role', '=', 'owner').executeTakeFirstOrThrow(),
  );
  return row.user_id;
}

describe('publication manuelle (PUB-09)', () => {
  it('au créneau, le post part par e-mail au titulaire, même sans connexion valable, sans appel à LinkedIn', async () => {
    const s = await scene('expired');
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ publish_mode: 'manual' }).where('id', '=', s.accountId).execute());
    const postId = await validatedPost(s);
    await attachPhotos(s, postId, [1, 2]);
    const report = await runPublicationTick(s.deps(() => minutes(1)));
    expect(report.manual).toEqual([postId]);
    expect(s.linkedin.published).toHaveLength(0);
    // Il n'est « publié » qu'une fois l'e-mail réellement parti (A2-16).
    expect(await postRow(postId)).toMatchObject({ status: 'en_publication', published_manually: true, external_post_url: null });
    const sent = await notificationsOf(postId, 'publication_manuelle');
    expect(sent.map((n) => n.channel).sort()).toEqual(['email', 'in_app']);
    expect(sent[0]?.user_id).toBe(s.holderId);
    // Une seule fois : le post a quitté la file.
    expect((await runPublicationTick(s.deps(() => minutes(2)))).manual).toEqual([]);
    await runEmailDispatch({ db, mailer: new ConsoleMailer(), appUrl: 'https://app.test', media: s.media, clock: () => minutes(3) });
    expect(await postRow(postId)).toMatchObject({ status: 'publie', published_manually: true });
  });

  it('e-mail refusé : le post passe en erreur, l’équipe est alertée, « Réessayer » renvoie un e-mail (A2-16)', async () => {
    const s = await scene();
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ publish_mode: 'manual' }).where('id', '=', s.accountId).execute());
    const postId = await validatedPost(s, { first_comment: 'Le lien du guide' });
    await runPublicationTick(s.deps(() => minutes(1)));
    const refusing: Mailer = { send: async () => Promise.reject(new MailError('Adresse refusée', false)) };
    await runEmailDispatch({ db, mailer: refusing, appUrl: 'https://app.test', clock: () => minutes(2) });
    expect(await postRow(postId)).toMatchObject({ status: 'erreur', last_error: expect.stringContaining('e-mail') });
    expect((await notificationsOf(postId, 'publication_erreur')).length).toBeGreaterThan(0);

    await retryPublication(db, s.holderId, postId, minutes(3));
    expect((await runPublicationTick(s.deps(() => minutes(3)))).manual).toEqual([postId]);
    expect(s.linkedin.published).toHaveLength(0);
    const mailer = new ConsoleMailer();
    await runEmailDispatch({ db, mailer, appUrl: 'https://app.test', clock: () => minutes(4) });
    expect(mailer.sent.filter((m) => m.tag === 'publication_manuelle').at(-1)?.text).toContain('Le lien du guide');
    expect(await postRow(postId)).toMatchObject({ status: 'publie' });
  });
});

describe('une file qui ne se bloque jamais (A2-01, A2-02)', () => {
  it('50 posts d’un compte en pause ne retardent pas le post d’un autre client', async () => {
    const blocked = await scene();
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ status: 'paused' }).where('id', '=', blocked.accountId).execute());
    for (let i = 0; i < 55; i += 1) await validatedPost(blocked, { scheduled_at: minutes(-(600 + i)) });
    const healthy = await scene();
    const victim = await validatedPost(healthy, { scheduled_at: minutes(-1) });
    await runPublicationTick(healthy.deps(() => minutes(0)));
    expect((await postRow(victim)).status).toBe('publie');
    expect(blocked.linkedin.published).toHaveLength(0);
  });

  it('une nouvelle tentative attend la reprise d’un compte mis en pause', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    s.linkedin.failNext(linkedInFailures.serviceUnavailable());
    await runPublicationTick(s.deps(() => minutes(0)));
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ status: 'paused' }).where('id', '=', s.accountId).execute());
    await runPublicationTick(s.deps(() => minutes(2)));
    expect(s.linkedin.published).toHaveLength(0);
    expect((await postRow(postId)).status).toBe('en_publication');
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ status: 'connected' }).where('id', '=', s.accountId).execute());
    await runPublicationTick(s.deps(() => minutes(3)));
    expect((await postRow(postId)).status).toBe('publie');
    expect(s.linkedin.published).toHaveLength(1);
  });

  it('« Réessayer » est refusé tant que le compte est en pause', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    s.linkedin.failNext(linkedInFailures.tokenRevoked());
    await runPublicationTick(s.deps(() => minutes(0)));
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ status: 'paused' }).where('id', '=', s.accountId).execute());
    await expect(retryPublication(db, s.holderId, postId, minutes(1))).rejects.toMatchObject({ code: 'compte_en_pause' });
    expect((await postRow(postId)).status).toBe('erreur');
  });
});

describe('rien ne se perd en silence (A2-06, A2-07, A2-10, A2-12, A2-17, A7-18)', () => {
  it('abandon pour événement passé, compte encore expiré : titulaire et admin sont prévenus aussitôt', async () => {
    const s = await scene('expired');
    const postId = await validatedPost(s, { must_publish_by: minutes(30) });
    expect((await runPublicationTick(s.deps(() => minutes(10)))).abandoned).toEqual([]);
    expect((await runPublicationTick(s.deps(() => minutes(31)))).abandoned).toEqual([postId]);
    const alerts = await notificationsOf(postId, 'post_abandonne');
    expect(new Set(alerts.map((a) => a.user_id))).toEqual(new Set([s.holderId, s.adminId, await orgOwner(s.orgId)]));
    expect(new Set(alerts.map((a) => a.channel))).toEqual(new Set(['email', 'in_app']));
  });

  it('après une panne de plus de 21 minutes, le post repart seul au retour de LinkedIn, une alerte, une publication', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    s.linkedin.failNext(...Array.from({ length: 5 }, linkedInFailures.connectionRefused));
    for (const at of [0, 1, 6, 21]) await runPublicationTick(s.deps(() => minutes(at)));
    const failed = await postRow(postId);
    expect(failed).toMatchObject({ status: 'erreur', last_error: expect.stringContaining('repartira seul') });
    expect(failed.next_publish_attempt_at?.toISOString()).toBe(minutes(81).toISOString());
    const alerts = (await notificationsOf(postId, 'publication_erreur')).length;

    await runPublicationTick(s.deps(() => minutes(81))); // encore en panne
    expect((await postRow(postId)).status).toBe('erreur');
    expect((await notificationsOf(postId, 'publication_erreur')).length).toBe(alerts);

    await runPublicationTick(s.deps(() => minutes(141)));
    expect(await postRow(postId)).toMatchObject({ status: 'publie', next_publish_attempt_at: null, publish_resume_until: null, last_error: null });
    expect(s.linkedin.published).toHaveLength(1);
  });

  it('panne qui dure au-delà de la reprise : message d’échec définitif, sans promesse, avec une seconde alerte', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    s.linkedin.failNext(...Array.from({ length: 60 }, linkedInFailures.connectionRefused));
    for (const at of [0, 1, 6, 21]) await runPublicationTick(s.deps(() => minutes(at)));
    const before = (await notificationsOf(postId, 'publication_erreur')).length;
    for (let hour = 1; hour <= 30; hour += 1) await runPublicationTick(s.deps(() => minutes(21 + hour * 60)));
    const row = await postRow(postId);
    expect(row).toMatchObject({ status: 'erreur', next_publish_attempt_at: null, publish_resume_until: null });
    expect(row.last_error).toMatch(/n’est pas parti/);
    expect(row.last_error).not.toMatch(/nouvel essai plus tard|repartira/);
    expect((await notificationsOf(postId, 'publication_erreur')).length).toBeGreaterThan(before);
  });

  it('limite d’appels LinkedIn : reprise après la remise à zéro de minuit UTC, sans insister avant', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    s.linkedin.failNext(linkedInFailures.rateLimited());
    await runPublicationTick(s.deps(() => minutes(0)));
    const row = await postRow(postId);
    expect(row).toMatchObject({ status: 'erreur', last_error: expect.stringContaining('limite') });
    expect(row.next_publish_attempt_at?.toISOString()).toBe('2026-11-18T00:05:00.000Z');
    await runPublicationTick(s.deps(() => minutes(5)));
    expect(s.linkedin.published).toHaveLength(0);
    // 1 h 05 à Paris : hors des plages autorisées, le post prend le premier créneau du matin.
    await runPublicationTick(s.deps(() => new Date('2026-11-18T00:05:00Z')));
    const moved = await postRow(postId);
    expect(moved.status).toBe('erreur');
    expect(moved.next_publish_attempt_at?.getTime()).toBeGreaterThan(new Date('2026-11-18T06:00:00Z').getTime());
    await runPublicationTick(s.deps(() => moved.next_publish_attempt_at as Date));
    expect((await postRow(postId)).status).toBe('publie');
    expect(s.linkedin.published).toHaveLength(1);
  });

  it('une issue incertaine n’entre jamais dans la reprise automatique', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    s.linkedin.failNext(linkedInFailures.createdThenLost());
    await runPublicationTick(s.deps(() => minutes(0)));
    expect(await postRow(postId)).toMatchObject({ status: 'erreur', next_publish_attempt_at: null, publish_resume_until: null });
  });

  it('post validé déplacé pour retard : ligne d’historique et alerte du titulaire', async () => {
    const s = await scene();
    const postId = await validatedPost(s, { scheduled_at: minutes(-7 * 24 * 60), week_start: '2026-11-09' });
    await runPublicationTick(s.deps(() => minutes(10)));
    const history = await asSystem(db, (trx) => trx.selectFrom('post_status_history').select(['from_status', 'to_status', 'reason']).where('post_id', '=', postId).execute());
    expect(history).toEqual([expect.objectContaining({ from_status: 'valide', to_status: 'valide', reason: expect.stringContaining('Départ manqué') })]);
    const alerts = await notificationsOf(postId, 'post_replanifie');
    expect(alerts.map((a) => a.channel).sort()).toEqual(['email', 'in_app']);
    expect(alerts[0]?.user_id).toBe(s.holderId);
  });

  it('marqueur retrouvé au créneau : le post revient en validation et le titulaire est prévenu', async () => {
    const s = await scene();
    const postId = await validatedPost(s, { body: 'Rendez-vous le [À COMPLÉTER : date].', reminders_sent: ['3h@x'] });
    await runPublicationTick(s.deps(() => minutes(0)));
    expect(await postRow(postId)).toMatchObject({ status: 'a_valider', reminders_sent: [] });
    expect((await notificationsOf(postId, 'post_a_revalider')).map((a) => a.channel).sort()).toEqual(['email', 'in_app']);
  });

  it('premier commentaire refusé : le titulaire reçoit le texte à poster à la main', async () => {
    const s = await scene();
    s.linkedin.failNextComment = true;
    const postId = await validatedPost(s, { first_comment: 'Le lien du guide' });
    await runPublicationTick(s.deps(() => minutes(0)));
    expect(await postRow(postId)).toMatchObject({ status: 'publie', first_comment_status: 'failed' });
    const alerts = await notificationsOf(postId, 'commentaire_echec');
    expect(alerts.map((a) => a.channel).sort()).toEqual(['email', 'in_app']);
    expect(alerts[0]?.user_id).toBe(s.holderId);
  });

  it('jeton refusé à la publication : alerte immédiate, et la surveillance ne rétablit pas le compte (A2-09)', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    s.linkedin.failNext(linkedInFailures.tokenRevoked());
    await runPublicationTick(s.deps(() => minutes(0)));
    expect((await postRow(postId)).status).toBe('erreur');
    const read = () => asSystem(db, async (trx) => ({
      account: await trx.selectFrom('social_accounts').select('status').where('id', '=', s.accountId).executeTakeFirstOrThrow(),
      alerts: await trx.selectFrom('notifications').select('id').where('workspace_id', '=', s.workspaceId).where('kind', '=', 'connexion_expiree').where('channel', '=', 'email').execute(),
    }));
    await runTokenCheck({ db, oauth: null, cipher, clock: () => minutes(60) });
    const after = await read();
    expect(after.account.status).toBe('expired');
    expect(after.alerts.length).toBe(3); // titulaire, admin, propriétaire : une fois chacun
    const next = await validatedPost(s, { scheduled_at: minutes(120) });
    await runPublicationTick(s.deps(() => minutes(121)));
    expect((await postRow(next)).status).toBe('valide');
  });
});

describe('publication par un scénario du client (LNK-08)', () => {
  it('envoi signé au webhook ; publié avec l’URN renvoyée ; 5xx : issue incertaine', async () => {
    const s = await scene('expired');
    const secret = 'whsec_test';
    await asSystem(db, async (trx) => {
      await trx.updateTable('social_accounts').set({ publish_mode: 'webhook' }).where('id', '=', s.accountId).execute();
      await trx
        .insertInto('account_webhooks')
        .values({ account_id: s.accountId, workspace_id: s.workspaceId, url: 'https://hook.example.test/abc', secret_enc: cipher.encrypt(secret, `webhook:${s.accountId}`) })
        .execute();
    });
    const calls: { url: string; signature: string; body: string }[] = [];
    const ok = (async (url: string, init: RequestInit) => {
      calls.push({ url, signature: String((init.headers as Record<string, string>)['x-signature']), body: String(init.body) });
      return new Response(JSON.stringify({ urn: 'urn:li:share:777', url: 'https://www.linkedin.com/feed/update/urn:li:share:777' }), { status: 200 });
    }) as unknown as typeof fetch;
    const postId = await validatedPost(s);
    await attachPhotos(s, postId, [1]);
    const deps = (now: () => Date) => ({ ...s.deps(now), fetch: ok });
    await runPublicationTick(deps(() => minutes(1)));
    await runPublicationTick(deps(() => minutes(2)));
    expect(s.linkedin.published).toHaveLength(0);
    expect(await postRow(postId)).toMatchObject({ status: 'publie', external_post_urn: 'urn:li:share:777', published_manually: false });
    const [call] = calls;
    const { createHmac } = await import('node:crypto');
    const [t, v1] = (call?.signature ?? '').split(',').map((p) => p.split('=')[1]);
    expect(createHmac('sha256', secret).update(`${t}.${call?.body}`).digest('hex')).toBe(v1);
    expect(JSON.parse(call?.body ?? '{}')).toMatchObject({ event: 'post.a_publier', postId, images: [expect.objectContaining({ position: 1, mime: 'image/png' })] });

    const failing = (async () => new Response('erreur', { status: 502 })) as unknown as typeof fetch;
    const other = await validatedPost(s, { scheduled_at: minutes(60) });
    await runPublicationTick({ ...s.deps(() => minutes(61)), fetch: failing });
    await runPublicationTick({ ...s.deps(() => minutes(62)), fetch: failing });
    expect(await postRow(other)).toMatchObject({ status: 'erreur' });
  });
});

describe('premier commentaire (PUB-07)', () => {
  it('publié juste après le post ; refusé par LinkedIn : noté, le post reste publié', async () => {
    const s = await scene();
    const postId = await validatedPost(s, { first_comment: 'Le lien vers notre guide : https://exemple.fr/guide' });
    await runPublicationTick(s.deps(() => minutes(1)));
    await runPublicationTick(s.deps(() => minutes(2)));
    expect(await postRow(postId)).toMatchObject({ status: 'publie', first_comment_status: 'posted' });
    expect(s.linkedin.comments).toEqual([expect.objectContaining({ postUrn: (await postRow(postId)).external_post_urn, text: expect.stringContaining('guide') })]);

    s.linkedin.failNextComment = true;
    const other = await validatedPost(s, { scheduled_at: minutes(60), first_comment: 'Complément' });
    await runPublicationTick(s.deps(() => minutes(61)));
    await runPublicationTick(s.deps(() => minutes(62)));
    expect(await postRow(other)).toMatchObject({ status: 'publie', first_comment_status: 'failed', first_comment_error: expect.any(String) });
  });
});

describe('carrousel PDF (VIS-10)', () => {
  it('un PDF du post part comme document LinkedIn, sans image', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    await asSystem(db, async (trx) => {
      const key = `${s.workspaceId}/visuels/c.pdf`;
      await s.media.write(key, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
      const asset = await trx.insertInto('media_assets').values({ workspace_id: s.workspaceId, kind: 'rendered', storage_key: key, mime: 'application/pdf' }).returning('id').executeTakeFirstOrThrow();
      const { current_version_id: version } = await trx.selectFrom('posts').select('current_version_id').where('id', '=', postId).executeTakeFirstOrThrow();
      await trx.insertInto('post_media').values({ workspace_id: s.workspaceId, post_id: postId, asset_id: asset.id, position: 1, alt_text: 'Trois réflexes', visual_text_version_id: version }).execute();
    });
    await runPublicationTick(s.deps(() => minutes(1)));
    await runPublicationTick(s.deps(() => minutes(2)));
    expect(await postRow(postId)).toMatchObject({ status: 'publie' });
    expect(s.linkedin.published[0]?.request).toMatchObject({ images: [], document: { title: 'Trois réflexes' } });
  });
});

describe('relais d’un post de la page (M10)', () => {
  it('part comme repartage du post de la page, sans média ; page publiée à la main : le relais échoue clairement', async () => {
    const s = await scene();
    const pageId = await createAccount(db, s.workspaceId, { display_name: 'Secutop', kind: 'page' });
    const parent = await createPost(db, s.workspaceId, pageId, { status: 'publie', scheduled_at: minutes(-60), published_at: minutes(-60), external_post_urn: 'urn:li:share:7000' });
    const reshare = await validatedPost(s, { body: 'Fier de ce que l’équipe a monté.', reshare_of_post_id: parent });
    await runPublicationTick(s.deps(() => minutes(1)));
    expect(await postRow(reshare)).toMatchObject({ status: 'publie' });
    expect(s.linkedin.published.at(-1)?.request).toMatchObject({ text: 'Fier de ce que l’équipe a monté.', images: [], reshareOf: 'urn:li:share:7000' });

    const manual = await createPost(db, s.workspaceId, pageId, { status: 'publie', scheduled_at: minutes(-30), published_at: minutes(-30), published_manually: true });
    const orphan = await validatedPost(s, { scheduled_at: minutes(2), reshare_of_post_id: manual });
    const count = s.linkedin.published.length;
    await runPublicationTick(s.deps(() => minutes(3)));
    expect(s.linkedin.published).toHaveLength(count);
    const row = await postRow(orphan);
    expect(row.status).not.toBe('publie');
    expect(row.last_error).toBe('Le post de la page n’est pas en ligne sur LinkedIn : ce relais ne peut pas partir.');
  });
});

describe('vidéo et sondage (M4)', () => {
  async function attachVideo(s: Scene, postId: string): Promise<void> {
    await asSystem(db, async (trx) => {
      const key = `${s.workspaceId}/${postId}/video.mp4`;
      await s.media.write(key, new Uint8Array([7, 7, 7]));
      const asset = await trx.insertInto('media_assets').values({ workspace_id: s.workspaceId, kind: 'upload', storage_key: key, mime: 'video/mp4' }).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('post_media').values({ workspace_id: s.workspaceId, post_id: postId, asset_id: asset.id, position: 1, alt_text: 'Chantier' }).execute();
    });
  }
  const poll = { question: 'Quel réflexe oubliez-vous ?', options: ['Aérer', 'Ranger'], duration: 'THREE_DAYS' };

  it('la vidéo part par l’API Videos, sans image ; le sondage part avec sa question et ses réponses', async () => {
    const s = await scene();
    const withVideo = await validatedPost(s);
    await attachVideo(s, withVideo);
    const withPoll = await validatedPost(s, { scheduled_at: minutes(30), poll: JSON.stringify(poll) });
    await runPublicationTick(s.deps(() => minutes(1)));
    await runPublicationTick(s.deps(() => minutes(31)));
    expect(await postRow(withVideo)).toMatchObject({ status: 'publie' });
    expect(await postRow(withPoll)).toMatchObject({ status: 'publie' });
    expect(s.linkedin.published[0]?.request).toMatchObject({ images: [], video: { bytes: new Uint8Array([7, 7, 7]), title: 'Chantier' } });
    expect(s.linkedin.published[1]?.request).toMatchObject({ images: [], poll });
  });

  it('vidéo encore en traitement chez LinkedIn : nouvel essai deux minutes après, sans renvoi ni relance entamée', async () => {
    const s = await scene();
    const postId = await validatedPost(s);
    await attachVideo(s, postId);
    const seen: (PublishRequest['video'] | undefined)[] = [];
    const publish = s.linkedin.publish.bind(s.linkedin);
    s.linkedin.publish = async (token, request) => {
      seen.push(request.video);
      if (seen.length === 1) {
        await request.video?.onUploaded?.('urn:li:video:V9');
        throw new LinkedInError({ kind: 'server', phase: 'image_upload', outcome: 'not_created', code: MEDIA_PROCESSING_CODE, message: 'Vidéo encore en cours de traitement chez LinkedIn' });
      }
      return publish(token, request);
    };
    await runPublicationTick(s.deps(() => minutes(1)));
    const waiting = await asSystem(db, (trx) => trx.selectFrom('posts').select(['status', 'publish_retries_left', 'next_publish_attempt_at', 'last_error']).where('id', '=', postId).executeTakeFirstOrThrow());
    expect(waiting).toMatchObject({ status: 'en_publication', publish_retries_left: RETRY_DELAYS_MINUTES.length, next_publish_attempt_at: minutes(3), last_error: null });
    await runPublicationTick(s.deps(() => minutes(3)));
    expect(await postRow(postId)).toMatchObject({ status: 'publie' });
    expect(seen[1]?.uploaded).toEqual({ urn: 'urn:li:video:V9', at: minutes(1) });
  });

  it('scénario Make : vidéo ou sondage refusés avec un message clair, rien n’est envoyé', async () => {
    const s = await scene('expired');
    await asSystem(db, async (trx) => {
      await trx.updateTable('social_accounts').set({ publish_mode: 'webhook' }).where('id', '=', s.accountId).execute();
      await trx.insertInto('account_webhooks').values({ account_id: s.accountId, workspace_id: s.workspaceId, url: 'https://hook.example.test/abc', secret_enc: cipher.encrypt('s', `webhook:${s.accountId}`) }).execute();
    });
    let sent = 0;
    const hook = (async () => {
      sent += 1;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const postId = await validatedPost(s, { poll: JSON.stringify(poll) });
    await runPublicationTick({ ...s.deps(() => minutes(1)), fetch: hook });
    expect(sent).toBe(0);
    expect((await postRow(postId)).last_error).toBe('Une vidéo ou un sondage ne passe pas par un scénario Make : publiez ce post depuis LinkedIn.');
  });
});

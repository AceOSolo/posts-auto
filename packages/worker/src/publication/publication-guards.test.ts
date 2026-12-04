/**
 * Une relance ne survit ni à une déconnexion ni à un changement d'état, et ne part jamais hors
 * des plages autorisées (V1-01, V1-02, V1-03, V1-07, V3-07). Vrai worker, vraie base, faux LinkedIn.
 */
import { randomBytes } from 'node:crypto';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { FakeLinkedIn, type LinkedInOAuth, type LinkedInPublisher, type MemberProfile, type TokenSet, linkedInFailures } from '@posts-auto/linkedin';
import { connectProfile, decidePost, disconnectAccount, removeMember, retryPublicationOutcome, setAccountPaused, setAutoValidate } from '@posts-auto/services';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MemoryMediaStore } from '../media/media-store.ts';
import { TokenCipher } from '../secrets/token-cipher.ts';
import { type PublicationDeps, runPublicationTick } from './publication.ts';

let db: Database;
const cipher = new TokenCipher(new Map([['k1', randomBytes(32)]]), 'k1');

beforeAll(async () => {
  db = await openTestDatabase();
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterAll(() => closeTestDatabase(db));
// La base est partagée : aucun post d'un test ne doit repartir dans le suivant.
afterEach(() =>
  asSystem(db, (trx) =>
    trx.updateTable('posts').set({ status: 'abandonne', next_publish_attempt_at: null, publish_resume_until: null, publish_lease_until: null }).where('status', 'in', ['valide', 'en_publication', 'erreur']).execute(),
  ),
);

// Vendredi 20 novembre 2026, 12h00 à Paris.
const FRIDAY_NOON = new Date('2026-11-20T11:00:00Z');
const minutes = (n: number) => new Date(FRIDAY_NOON.getTime() + n * 60_000);
const SUNDAY_23H = new Date('2026-11-22T22:00:00Z');

class StubOAuth implements LinkedInOAuth {
  readonly clientId = 'app-a';
  constructor(readonly urn: string) {}
  authorizationUrl(): string {
    return 'https://linkedin.example/auth';
  }
  async exchangeCode(code: string, now: Date): Promise<TokenSet> {
    return { accessToken: `AT-${code}`, expiresAt: new Date(now.getTime() + 60 * 86_400_000), refreshToken: null, refreshExpiresAt: null, scopes: ['openid', 'profile', 'w_member_social'] };
  }
  async refresh(): Promise<TokenSet> {
    throw new Error('non utilisé');
  }
  async memberProfile(): Promise<MemberProfile> {
    return { sub: 'p', urn: this.urn, name: 'Titulaire', pictureUrl: null };
  }
}

async function scene() {
  const org = await createOrganization(db);
  const workspaceId = org.workspaceIds[0] as string;
  const holderId = await createUser(db, 'titulaire');
  const adminId = await createUser(db, 'admin');
  await addMember(db, workspaceId, holderId, 'contributor');
  await addMember(db, workspaceId, adminId, 'admin');
  const urn = `urn:li:person:${randomBytes(6).toString('hex')}`;
  const accountId = await createAccount(db, workspaceId, { holder_user_id: holderId, status: 'connected', external_urn: urn });
  await asSystem(db, (trx) =>
    trx
      .insertInto('social_tokens')
      .values({ account_id: accountId, workspace_id: workspaceId, oauth_client_id: 'app-a', access_token_enc: cipher.encrypt(`TOKEN-${accountId}`, accountId), scopes: ['w_member_social'], expires_at: minutes(60 * 24 * 50) })
      .execute(),
  );
  const linkedin = new FakeLinkedIn();
  const media = new MemoryMediaStore();
  const oauth = new StubOAuth(urn);
  const reconnect = (at: Date) => connectProfile(db, { oauth, cipher }, { userId: holderId, workspaceId, code: 'code', aiLearning: false }, at);
  const deps = (now: Date, publisher: LinkedInPublisher = linkedin): PublicationDeps => ({ db, linkedin: publisher, media, cipher, clock: () => now });
  return { workspaceId, accountId, holderId, adminId, linkedin, media, reconnect, deps };
}

const postRow = (id: string) => asSystem(db, (trx) => trx.selectFrom('posts').selectAll().where('id', '=', id).executeTakeFirstOrThrow());
const historyOf = (id: string) => asSystem(db, (trx) => trx.selectFrom('post_status_history').select(['from_status', 'to_status', 'reason']).where('post_id', '=', id).orderBy('id').execute());
const alertsOf = (id: string, kind: string) =>
  asSystem(db, (trx) => trx.selectFrom('notifications').select(['user_id', 'channel']).where('kind', '=', kind).where(sql<string>`payload ->> 'postId'`, '=', id).execute());

type Scene = Awaited<ReturnType<typeof scene>>;
const validated = (s: Scene, values: Parameters<typeof createPost>[3] = {}) => createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: FRIDAY_NOON, ...values });

/** Une panne 503 : le post reste « en cours d'envoi », relance programmée. */
async function retrying(s: Scene, values: Parameters<typeof createPost>[3] = {}) {
  const postId = await validated(s, values);
  s.linkedin.failNext(linkedInFailures.serviceUnavailable());
  await runPublicationTick(s.deps(minutes(0)));
  expect(await postRow(postId)).toMatchObject({ status: 'en_publication', next_publish_attempt_at: minutes(1) });
  return postId;
}

/** Quatre échecs : le post est en erreur, avec une reprise automatique programmée. */
async function resuming(s: Scene) {
  const postId = await validated(s);
  s.linkedin.failNext(...Array.from({ length: 4 }, linkedInFailures.serviceUnavailable));
  for (const at of [0, 1, 6, 21]) await runPublicationTick(s.deps(minutes(at)));
  expect((await postRow(postId)).status).toBe('erreur');
  expect((await postRow(postId)).publish_resume_until).not.toBeNull();
  return postId;
}

describe('une relance ne survit pas à une déconnexion (V1-01)', () => {
  it('reproduction : relance programmée, déconnexion, reconnexion : rien ne part sans nouvelle validation', async () => {
    const s = await scene();
    const postId = await retrying(s);

    await disconnectAccount(db, s.adminId, s.accountId, minutes(0.5));
    expect(await postRow(postId)).toMatchObject({ status: 'a_valider', next_publish_attempt_at: null, publish_lease_until: null, publish_resume_until: null });
    expect((await alertsOf(postId, 'post_a_revalider')).map((a) => a.user_id)).toContain(s.holderId);

    await s.reconnect(minutes(2));
    await runPublicationTick(s.deps(minutes(3)));
    expect(s.linkedin.published).toHaveLength(0);
    expect((await postRow(postId)).status).toBe('a_valider');
    expect((await historyOf(postId)).at(-1)).toMatchObject({ from_status: 'en_publication', to_status: 'a_valider' });
  });

  it('variante : post en erreur avec reprise automatique', async () => {
    const s = await scene();
    const postId = await resuming(s);
    await disconnectAccount(db, s.holderId, s.accountId, minutes(30));
    expect(await postRow(postId)).toMatchObject({ status: 'a_valider', next_publish_attempt_at: null, publish_resume_until: null });
    await s.reconnect(minutes(31));
    await runPublicationTick(s.deps(minutes(90)));
    expect(s.linkedin.published).toHaveLength(0);
  });

  it('variante : déconnexion et reconnexion pendant l’envoi, qui échoue ensuite : aucune relance', async () => {
    const s = await scene();
    const postId = await validated(s);
    const publisher: LinkedInPublisher = {
      publish: async () => {
        await disconnectAccount(db, s.holderId, s.accountId, minutes(0));
        await s.reconnect(minutes(0));
        throw (linkedInFailures.serviceUnavailable() as { error: Error }).error;
      },
    };
    await runPublicationTick(s.deps(minutes(0), publisher));
    expect(await postRow(postId)).toMatchObject({ status: 'a_valider', next_publish_attempt_at: null });
    await runPublicationTick(s.deps(minutes(2)));
    expect(s.linkedin.published).toHaveLength(0);
  });

  it('une issue incertaine reste à vérifier : la déconnexion ne la fait pas repartir', async () => {
    const s = await scene();
    const postId = await validated(s);
    s.linkedin.failNext(linkedInFailures.createdThenLost());
    await runPublicationTick(s.deps(minutes(0)));
    await disconnectAccount(db, s.holderId, s.accountId, minutes(1));
    expect(await postRow(postId)).toMatchObject({ status: 'erreur', next_publish_attempt_at: null });
  });

  it('variante : « publier sans me demander » retiré pendant une relance', async () => {
    const s = await scene();
    // Accord donné avant le retrait de l'option (D2) : il ne s'active plus par le service.
    await asSystem(db, (trx) => trx.insertInto('account_consents').values({ workspace_id: s.workspaceId, account_id: s.accountId, user_id: s.holderId, kind: 'auto_validate', text_version: 'test', granted_at: minutes(-10) }).execute());
    await expect(setAutoValidate(db, s.holderId, s.accountId, true, minutes(-9))).rejects.toMatchObject({ code: 'publication_auto_retiree' });
    const postId = await validated(s);
    await asSystem(db, (trx) =>
      trx.insertInto('post_status_history').values({ workspace_id: s.workspaceId, post_id: postId, from_status: 'a_valider', to_status: 'valide', actor_kind: 'system', reason: 'Validé automatiquement : le titulaire a activé « publier sans me demander »', at: minutes(-5) }).execute(),
    );
    s.linkedin.failNext(linkedInFailures.serviceUnavailable());
    await runPublicationTick(s.deps(minutes(0)));
    await setAutoValidate(db, s.holderId, s.accountId, false, minutes(0.5));
    await runPublicationTick(s.deps(minutes(2)));
    expect(s.linkedin.published).toHaveLength(0);
    expect((await postRow(postId)).status).toBe('a_valider');
  });

  it('une reconnexion ne lève pas une pause : la relance attend la reprise', async () => {
    const s = await scene();
    const postId = await retrying(s);
    await setAccountPaused(db, s.adminId, s.accountId, true, minutes(0.5));
    await s.reconnect(minutes(1));
    await runPublicationTick(s.deps(minutes(2)));
    expect(s.linkedin.published).toHaveLength(0);
    expect((await postRow(postId)).status).toBe('en_publication');
  });
});

describe('une relance ne part jamais hors des plages autorisées (V1-02)', () => {
  it('reproduction : pause le vendredi, reprise le dimanche à 23 h : départ au prochain créneau permis', async () => {
    const s = await scene();
    const postId = await retrying(s);
    await setAccountPaused(db, s.adminId, s.accountId, true, minutes(0.5));
    await setAccountPaused(db, s.adminId, s.accountId, false, SUNDAY_23H);

    await runPublicationTick(s.deps(SUNDAY_23H));
    expect(s.linkedin.published).toHaveLength(0);
    const moved = await postRow(postId);
    expect(moved.status).toBe('valide');
    expect(moved.scheduled_at.getTime()).toBeGreaterThan(SUNDAY_23H.getTime());
    expect((await alertsOf(postId, 'post_replanifie')).map((a) => a.user_id)).toContain(s.holderId);

    await runPublicationTick(s.deps(moved.scheduled_at));
    expect((await postRow(postId)).status).toBe('publie');
    expect(s.linkedin.published).toHaveLength(1);
  });

  it('reprise dans les plages de la même semaine : la relance part aussitôt', async () => {
    const s = await scene();
    const postId = await retrying(s);
    await setAccountPaused(db, s.adminId, s.accountId, true, minutes(0.5));
    await setAccountPaused(db, s.adminId, s.accountId, false, minutes(120));
    await runPublicationTick(s.deps(minutes(120)));
    expect((await postRow(postId)).status).toBe('publie');
  });

  it('variante : un texte devenu bloquant n’est pas envoyé par la relance', async () => {
    const s = await scene();
    const postId = await retrying(s);
    await asSystem(db, async (trx) => {
      const version = await trx.insertInto('post_versions').values({ workspace_id: s.workspaceId, post_id: postId, revision: 2, body: 'Le [À COMPLÉTER : date]', author_kind: 'user' }).returning('id').executeTakeFirstOrThrow();
      await trx.updateTable('posts').set({ current_version_id: version.id }).where('id', '=', postId).execute();
    });
    await runPublicationTick(s.deps(minutes(2)));
    expect(s.linkedin.published).toHaveLength(0);
    expect((await postRow(postId)).status).toBe('a_valider');
  });
});

describe('toutes les voies vers l’envoi suivent la même règle (W1-01, W1-02)', () => {
  /** Un 401, puis un autre post prend le créneau du post en erreur. */
  async function failedWithSlotTaken(s: Scene, mustPublishBy: Date) {
    const postId = await validated(s, { must_publish_by: mustPublishBy });
    s.linkedin.failNext(linkedInFailures.tokenRevoked());
    await runPublicationTick(s.deps(minutes(0)));
    expect((await postRow(postId)).status).toBe('erreur');
    await createPost(db, s.workspaceId, s.accountId, { status: 'a_valider', scheduled_at: FRIDAY_NOON });
    return postId;
  }

  it('reproduction W1-02 : déconnexion sans créneau libre : le post sort du circuit, alerte, 0 envoi', async () => {
    const s = await scene();
    const postId = await failedWithSlotTaken(s, minutes(60));
    await disconnectAccount(db, s.holderId, s.accountId, minutes(5));
    expect(await postRow(postId)).toMatchObject({ status: 'abandonne', next_publish_attempt_at: null, publish_resume_until: null });
    expect((await alertsOf(postId, 'post_abandonne')).length).toBeGreaterThan(0);

    await s.reconnect(minutes(6));
    expect((await postRow(postId)).status).toBe('abandonne');
    await runPublicationTick(s.deps(minutes(7)));
    expect(s.linkedin.published).toHaveLength(0);
  });

  it('variante : avec un créneau libre, le post repasse à valider et ne repart pas à la reconnexion', async () => {
    const s = await scene();
    const postId = await failedWithSlotTaken(s, minutes(60 * 24 * 10));
    await disconnectAccount(db, s.holderId, s.accountId, minutes(5));
    const row = await postRow(postId);
    expect(row.status).toBe('a_valider');
    expect(row.scheduled_at.getTime()).toBeGreaterThan(minutes(5).getTime());
    await s.reconnect(minutes(6));
    expect((await postRow(postId)).status).toBe('a_valider');
    await runPublicationTick(s.deps(row.scheduled_at));
    expect(s.linkedin.published).toHaveLength(0);
  });

  it('un échec d’avant la déconnexion, déjà en base, ne repart pas à la reconnexion', async () => {
    const s = await scene();
    const postId = await validated(s);
    s.linkedin.failNext(linkedInFailures.tokenRevoked());
    await runPublicationTick(s.deps(minutes(0)));
    // État laissé par une version précédente : déconnecté, le post est resté en erreur.
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ status: 'revoked', disconnected_at: minutes(5) }).where('id', '=', s.accountId).execute());
    await s.reconnect(minutes(6));
    expect((await postRow(postId)).status).toBe('a_valider');
    await runPublicationTick(s.deps(minutes(7)));
    expect(s.linkedin.published).toHaveLength(0);
  });

  it('une reprise automatique ne survit pas non plus à une validation périmée', async () => {
    const s = await scene();
    const postId = await resuming(s);
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ disconnected_at: minutes(30) }).where('id', '=', s.accountId).execute());
    await runPublicationTick(s.deps(minutes(90)));
    expect((await postRow(postId)).status).toBe('a_valider');
    expect(s.linkedin.published).toHaveLength(0);
  });

  it('un post en file dont la validation est périmée n’est pas envoyé', async () => {
    const s = await scene();
    const postId = await retrying(s);
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ disconnected_at: minutes(0.5) }).where('id', '=', s.accountId).execute());
    await runPublicationTick(s.deps(minutes(2)));
    expect((await postRow(postId)).status).toBe('a_valider');
    expect(s.linkedin.published).toHaveLength(0);
  });

  it('un post validé après la reconnexion part normalement', async () => {
    const s = await scene();
    await disconnectAccount(db, s.holderId, s.accountId, minutes(-60));
    await s.reconnect(minutes(-50));
    const postId = await createPost(db, s.workspaceId, s.accountId, { scheduled_at: FRIDAY_NOON });
    await decidePost(db, s.holderId, postId, { type: 'validate' }, minutes(-10));
    await runPublicationTick(s.deps(minutes(0)));
    expect((await postRow(postId)).status).toBe('publie');
  });

  it('reproduction W1-01 : deux clics sur « Réessayer » le soir : rien ne part avant le créneau annoncé', async () => {
    const s = await scene();
    const monday2242 = new Date('2026-11-23T21:42:00Z');
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'erreur', scheduled_at: new Date('2026-11-23T16:00:00Z'), week_start: '2026-11-23' });
    await asSystem(db, (trx) =>
      trx.insertInto('publish_attempts').values({ workspace_id: s.workspaceId, post_id: postId, attempt: 1, idempotency_key: `${postId}:1`, started_at: new Date('2026-11-23T16:00:00Z'), finished_at: new Date('2026-11-23T16:00:01Z'), outcome: 'not_created' }).execute(),
    );

    const first = await retryPublicationOutcome(db, s.holderId, postId, monday2242);
    expect(first).toMatchObject({ status: 'erreur', cause: 'hors_plage' });
    const announced = first.postponedTo as Date;
    const second = await retryPublicationOutcome(db, s.holderId, postId, new Date(monday2242.getTime() + 2000));
    expect(second).toEqual({ status: 'erreur', postponedTo: announced, cause: 'creneau_a_venir' });

    await runPublicationTick(s.deps(new Date(monday2242.getTime() + 60_000)));
    expect(s.linkedin.published).toHaveLength(0);

    await runPublicationTick(s.deps(announced));
    expect((await postRow(postId)).status).toBe('publie');
    expect(s.linkedin.published).toHaveLength(1);
  });

  it('une relance programmée juste après le créneau ne part pas la nuit', async () => {
    const s = await scene();
    const eighteen = new Date('2026-11-20T17:00:00Z'); // vendredi 18 h à Paris
    const postId = await validated(s, { scheduled_at: eighteen });
    s.linkedin.failNext(linkedInFailures.serviceUnavailable());
    await runPublicationTick(s.deps(eighteen));
    expect((await postRow(postId)).status).toBe('en_publication');
    await runPublicationTick(s.deps(new Date(eighteen.getTime() + 60_000)));
    const row = await postRow(postId);
    expect(row.status).toBe('valide');
    expect(row.scheduled_at.getTime()).toBeGreaterThan(eighteen.getTime());
    expect(s.linkedin.published).toHaveLength(0);
  });

  it('le premier départ garde sa tolérance d’horloge à la fin de la plage', async () => {
    const s = await scene();
    const eighteen = new Date('2026-11-20T17:00:00Z');
    const postId = await validated(s, { scheduled_at: eighteen });
    await runPublicationTick(s.deps(new Date(eighteen.getTime() + 30_000)));
    expect((await postRow(postId)).status).toBe('publie');
  });

  it('un créneau choisi à la main hors des plages part à son heure', async () => {
    const s = await scene();
    const twenty = new Date('2026-11-20T19:00:00Z');
    const postId = await validated(s, { scheduled_at: twenty });
    await runPublicationTick(s.deps(new Date(twenty.getTime() + 20_000)));
    expect((await postRow(postId)).status).toBe('publie');
  });
});

describe('un marqueur ne part jamais sur LinkedIn (W1-03)', () => {
  it('reproduction : marqueur avec un caractère invisible dans le texte d’un post validé', async () => {
    const s = await scene();
    const postId = await validated(s, { body: 'Webinaire le [À​ COMPLÉTER : date] pour vos équipes.' });
    await runPublicationTick(s.deps(minutes(0)));
    expect(s.linkedin.published).toHaveLength(0);
    expect((await postRow(postId)).status).toBe('a_valider');
  });

  it('variante : marqueur dans le premier commentaire d’un post validé', async () => {
    const s = await scene();
    const postId = await validated(s, { first_comment: 'Inscription : [À­ COMPLÉTER : lien]' });
    await runPublicationTick(s.deps(minutes(0)));
    expect(s.linkedin.published).toHaveLength(0);
    expect((await postRow(postId)).status).toBe('a_valider');
  });

  it('variante : commentaire devenu bloquant pendant une relance', async () => {
    const s = await scene();
    const postId = await retrying(s);
    await asSystem(db, (trx) => trx.updateTable('posts').set({ first_comment: '[À‍ VÉRIFIER] le lien' }).where('id', '=', postId).execute());
    await runPublicationTick(s.deps(minutes(2)));
    expect(s.linkedin.published).toHaveLength(0);
    expect((await postRow(postId)).status).toBe('a_valider');
  });
});

describe('personne retirée pendant une relance (V1-03)', () => {
  it('le post sort du circuit, est compté dans l’annonce, et plus rien ne part', async () => {
    const s = await scene();
    const postId = await retrying(s);
    const removal = await removeMember(db, s.adminId, s.workspaceId, s.holderId, minutes(0.5));
    expect(removal.withdrawn).toBe(1);
    expect(await postRow(postId)).toMatchObject({ status: 'abandonne', next_publish_attempt_at: null });
    await runPublicationTick(s.deps(minutes(60 * 25)));
    expect(s.linkedin.published).toHaveLength(0);
  });

  it('variante : post en erreur certaine : il sort aussi ; une issue incertaine reste à vérifier', async () => {
    const s = await scene();
    const failed = await resuming(s);
    const uncertain = await validated(s, { scheduled_at: minutes(120) });
    s.linkedin.failNext(linkedInFailures.createdThenLost());
    await runPublicationTick(s.deps(minutes(120)));
    await removeMember(db, s.adminId, s.workspaceId, s.holderId, minutes(121));
    expect((await postRow(failed)).status).toBe('abandonne');
    expect((await postRow(uncertain)).status).toBe('erreur');
  });
});

describe('image disparue (V1-07)', () => {
  async function withPhoto(s: Scene) {
    const postId = await validated(s);
    const key = `${s.workspaceId}/${postId}/photo.png`;
    await asSystem(db, async (trx) => {
      const asset = await trx.insertInto('media_assets').values({ workspace_id: s.workspaceId, kind: 'upload', storage_key: key, mime: 'image/png' }).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('post_media').values({ workspace_id: s.workspaceId, post_id: postId, asset_id: asset.id, position: 1 }).execute();
    });
    return { postId, key };
  }

  it('reproduction : échec immédiat, message juste, aucune relance et aucun envoi', async () => {
    const s = await scene();
    const { postId } = await withPhoto(s);
    await runPublicationTick(s.deps(minutes(0)));
    const row = await postRow(postId);
    expect(row).toMatchObject({ status: 'erreur', next_publish_attempt_at: null, publish_resume_until: null });
    expect(row.last_error).toContain('image de ce post est introuvable');
    expect(row.last_error).not.toContain('LinkedIn');
    await runPublicationTick(s.deps(minutes(90)));
    const attempts = await asSystem(db, (trx) => trx.selectFrom('publish_attempts').select('id').where('post_id', '=', postId).execute());
    expect(attempts).toHaveLength(1);
    expect(s.linkedin.published).toHaveLength(0);
  });

  it('panne du stockage : nouvel essai, sans accuser LinkedIn', async () => {
    const s = await scene();
    const { postId, key } = await withPhoto(s);
    await s.media.write(key, new Uint8Array([1]));
    const read = vi.spyOn(s.media, 'read').mockRejectedValueOnce(Object.assign(new Error('EIO'), { code: 'EIO' }));
    await runPublicationTick(s.deps(minutes(0)));
    const row = await postRow(postId);
    expect(row).toMatchObject({ status: 'en_publication', next_publish_attempt_at: minutes(1) });
    expect(row.last_error).toContain('images');
    expect(row.last_error).not.toContain('LinkedIn');
    read.mockRestore();
    await runPublicationTick(s.deps(minutes(1)));
    expect((await postRow(postId)).status).toBe('publie');
  });
});

describe('reconnexion après un échec de connexion (V3-07)', () => {
  it('reproduction : le post repart seul, sans ancien message', async () => {
    const s = await scene();
    const postId = await validated(s);
    s.linkedin.failNext(linkedInFailures.tokenRevoked());
    await runPublicationTick(s.deps(minutes(0)));
    expect(await postRow(postId)).toMatchObject({ status: 'erreur', last_error: expect.stringContaining('reconnectez') });

    await s.reconnect(minutes(30));
    expect(await postRow(postId)).toMatchObject({ status: 'valide', last_error: null });
    await runPublicationTick(s.deps(minutes(31)));
    expect((await postRow(postId)).status).toBe('publie');
    expect(s.linkedin.published).toHaveLength(1);
  });

  it('reconnexion de nuit : le post attend le prochain créneau permis', async () => {
    const s = await scene();
    const postId = await validated(s);
    s.linkedin.failNext(linkedInFailures.tokenRevoked());
    await runPublicationTick(s.deps(minutes(0)));
    const fridayNight = new Date('2026-11-20T22:00:00Z'); // 23 h à Paris, dans la fenêtre de reprise
    await s.reconnect(fridayNight);
    await runPublicationTick(s.deps(fridayNight));
    expect(s.linkedin.published).toHaveLength(0);
    const row = await postRow(postId);
    expect(row.status).toBe('valide');
    expect(row.scheduled_at.getTime()).toBeGreaterThan(fridayNight.getTime());
  });

  it('jamais un post à l’issue incertaine', async () => {
    const s = await scene();
    const postId = await validated(s);
    s.linkedin.failNext(linkedInFailures.createdThenLost());
    await runPublicationTick(s.deps(minutes(0)));
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ status: 'expired' }).where('id', '=', s.accountId).execute());
    await s.reconnect(minutes(30));
    await runPublicationTick(s.deps(minutes(31)));
    expect((await postRow(postId)).status).toBe('erreur');
    expect(s.linkedin.published).toHaveLength(1);
  });

  it('hors de la fenêtre de reprise : il ne repart pas seul, et le message dit quoi faire', async () => {
    const s = await scene();
    const postId = await validated(s);
    s.linkedin.failNext(linkedInFailures.tokenRevoked());
    await runPublicationTick(s.deps(minutes(0)));
    await s.reconnect(minutes(27 * 60));
    const row = await postRow(postId);
    expect(row.status).toBe('erreur');
    expect(row.last_error).toContain('rétablie');
    expect(row.last_error).not.toContain('reconnectez');
  });
});

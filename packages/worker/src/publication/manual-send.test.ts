/**
 * X1-01 : l'e-mail de publication manuelle est un envoi comme un autre. Juste avant qu'il parte,
 * la règle unique de départ s'applique sous le verrou du post.
 */
import { randomBytes } from 'node:crypto';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { FakeLinkedIn } from '@posts-auto/linkedin';
import { ConsoleMailer, MailError, type Mailer, decidePost, disconnectAccount, editPostText, undoRefusal } from '@posts-auto/services';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MemoryMediaStore } from '../media/media-store.ts';
import { runEmailDispatch } from '../notifications/email-dispatch.ts';
import { TokenCipher } from '../secrets/token-cipher.ts';
import { runPublicationTick } from './publication.ts';

let db: Database;
const cipher = new TokenCipher(new Map([['k1', randomBytes(32)]]), 'k1');
const NOON = new Date('2026-11-17T11:00:00Z');
const minutes = (n: number) => new Date(NOON.getTime() + n * 60_000);

beforeAll(async () => {
  db = await openTestDatabase();
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterAll(() => closeTestDatabase(db));

async function scene(mode: 'manual' | 'auto' = 'manual') {
  const org = await createOrganization(db);
  const workspaceId = org.workspaceIds[0] as string;
  const holderId = await createUser(db, 'titulaire');
  await addMember(db, workspaceId, holderId, 'contributor');
  const accountId = await createAccount(db, workspaceId, { holder_user_id: holderId, status: 'connected', publish_mode: mode });
  await asSystem(db, (trx) =>
    trx
      .insertInto('social_tokens')
      .values({ account_id: accountId, workspace_id: workspaceId, oauth_client_id: 'app-a', access_token_enc: cipher.encrypt(`TOKEN-${accountId}`, accountId), scopes: ['w_member_social'], expires_at: minutes(60 * 24 * 50) })
      .execute(),
  );
  const linkedin = new FakeLinkedIn();
  const media = new MemoryMediaStore();
  return { orgId: org.orgId, workspaceId, holderId, accountId, linkedin, media, deps: (at: Date) => ({ db, linkedin, media, cipher, clock: () => at }) };
}

const row = (id: string) => asSystem(db, (trx) => trx.selectFrom('posts').selectAll().where('id', '=', id).executeTakeFirstOrThrow());
const mails = (id: string) =>
  asSystem(db, (trx) =>
    trx.selectFrom('notifications').select(['channel', 'delivery_status', 'payload']).where('kind', '=', 'publication_manuelle').where(sql<string>`payload ->> 'postId'`, '=', id).execute(),
  );
const dispatch = (at: Date, mailer: Mailer = new ConsoleMailer()) => runEmailDispatch({ db, mailer, appUrl: 'https://app.test', clock: () => at });
/** Les e-mails de publication de ce post : la base est partagée entre les tests. */
const manualMails = (mailer: ConsoleMailer, postId: string) => mailer.sent.filter((mail) => mail.tag === 'publication_manuelle' && mail.text.includes(postId));

describe('l’e-mail en file repasse par la règle unique (X1-01)', () => {
  it('sans changement : il part, une fois, et le post devient publié', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    const mailer = new ConsoleMailer();
    await dispatch(minutes(2), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(1);
    expect((await row(postId)).status).toBe('publie');
  });

  it('déconnexion du compte : rien ne part, le post repasse à valider', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    await disconnectAccount(db, s.holderId, s.accountId, minutes(1));
    const mailer = new ConsoleMailer();
    await dispatch(minutes(2), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(0);
    expect(await row(postId)).toMatchObject({ status: 'a_valider', published_manually: false, published_at: null });
    // La notification « à publier maintenant » n'a plus d'objet.
    expect((await mails(postId)).filter((mail) => mail.channel === 'in_app')).toEqual([]);
  });

  it('compte en pause : rien ne part, le post reste validé et repart à la reprise', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ status: 'paused' }).where('id', '=', s.accountId).execute());
    const mailer = new ConsoleMailer();
    await dispatch(minutes(2), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(0);
    expect(await row(postId)).toMatchObject({ status: 'valide', published_manually: false });

    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ status: 'connected' }).where('id', '=', s.accountId).execute());
    await runPublicationTick(s.deps(minutes(3)));
    await dispatch(minutes(4), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(1);
    expect((await row(postId)).status).toBe('publie');
  });

  it('espace en pause : rien ne part, le post reste validé', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    await asSystem(db, (trx) => trx.updateTable('workspaces').set({ status: 'paused' }).where('id', '=', s.workspaceId).execute());
    const mailer = new ConsoleMailer();
    await dispatch(minutes(2), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(0);
    expect((await row(postId)).status).toBe('valide');
    await asSystem(db, (trx) => trx.updateTable('workspaces').set({ status: 'active' }).where('id', '=', s.workspaceId).execute());
  });

  it('événement passé : rien ne part, le post passe en erreur avec le motif', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON, must_publish_by: minutes(5) });
    await runPublicationTick(s.deps(minutes(1)));
    const mailer = new ConsoleMailer();
    await dispatch(minutes(6), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(0);
    expect(await row(postId)).toMatchObject({ status: 'erreur', last_error: expect.stringContaining('événement') });
  });

  it('refus du titulaire avant l’envoi : il l’emporte, rien ne part', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    expect(await decidePost(db, s.holderId, postId, { type: 'refuse', reason: 'mauvais_moment' }, minutes(1))).toMatchObject({ status: 'refuse', overrodeValidation: true });
    const mailer = new ConsoleMailer();
    await dispatch(minutes(2), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(0);
    expect((await row(postId)).status).toBe('refuse');
  });

  it('un refus pendant l’envoi attend sa fin : il ne peut pas annuler un e-mail déjà parti', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    let refusal: Promise<unknown> = Promise.resolve();
    const mailer: Mailer = {
      send: async () => {
        refusal = decidePost(db, s.holderId, postId, { type: 'refuse', reason: 'mauvais_moment' }, minutes(2)).catch((error: { code?: string }) => error.code);
        await new Promise((resolve) => setTimeout(resolve, 150));
      },
    };
    await dispatch(minutes(2), mailer);
    expect(await refusal).toBe('transition_not_allowed');
    expect((await row(postId)).status).toBe('publie');
  });

  it('panne d’e-mail puis déconnexion : le nouvel essai ne part pas', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    await dispatch(minutes(2), { send: () => Promise.reject(new MailError('Service indisponible', true)) });
    expect((await row(postId)).status).toBe('en_publication');
    await disconnectAccount(db, s.holderId, s.accountId, minutes(3));
    const mailer = new ConsoleMailer();
    await dispatch(minutes(4), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(0);
    expect((await row(postId)).status).toBe('a_valider');
  });

  it('compte revenu en automatique : pas d’e-mail, le post repart par LinkedIn', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ publish_mode: 'auto' }).where('id', '=', s.accountId).execute());
    const mailer = new ConsoleMailer();
    await dispatch(minutes(2), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(0);
    expect(await row(postId)).toMatchObject({ status: 'valide', published_manually: false });
    await runPublicationTick(s.deps(minutes(3)));
    expect(s.linkedin.published).toHaveLength(1);
    expect(await row(postId)).toMatchObject({ status: 'publie', published_manually: false });
  });

  it('l’e-mail d’un départ annulé ne sert jamais au suivant, qui porte le texte validé', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON, body: 'Ancien texte' });
    await runPublicationTick(s.deps(minutes(1)));
    await decidePost(db, s.holderId, postId, { type: 'refuse', reason: 'mauvais_moment' }, minutes(1));
    await undoRefusal(db, s.holderId, postId, minutes(1));
    await editPostText(db, s.holderId, postId, 'Nouveau texte validé', minutes(2));
    await decidePost(db, s.holderId, postId, { type: 'validate' }, minutes(2));
    await runPublicationTick(s.deps(minutes(3)));
    const queued = (await mails(postId)).filter((mail) => mail.channel === 'email');
    expect(queued).toHaveLength(2);

    const mailer = new ConsoleMailer();
    await dispatch(minutes(4), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(1);
    expect(manualMails(mailer, postId)[0]?.text).toContain('Nouveau texte validé');
    expect(manualMails(mailer, postId)[0]?.text).not.toContain('Ancien texte');
    expect((await row(postId)).status).toBe('publie');
  });

  it('page sans titulaire : tous les destinataires du départ reçoivent l’e-mail', async () => {
    const org = await createOrganization(db);
    const workspaceId = org.workspaceIds[0] as string;
    const first = await createUser(db, 'admin-1');
    const second = await createUser(db, 'admin-2');
    await addMember(db, workspaceId, first, 'admin');
    await addMember(db, workspaceId, second, 'admin');
    const accountId = await createAccount(db, workspaceId, { kind: 'page', status: 'connected', publish_mode: 'manual', holder_user_id: null });
    const postId = await createPost(db, workspaceId, accountId, { status: 'valide', scheduled_at: NOON });
    const linkedin = new FakeLinkedIn();
    await runPublicationTick({ db, linkedin, media: new MemoryMediaStore(), cipher, clock: () => minutes(1) });
    const mailer = new ConsoleMailer();
    await dispatch(minutes(2), mailer);
    expect(manualMails(mailer, postId).length).toBeGreaterThanOrEqual(2);
    expect((await row(postId)).status).toBe('publie');
  });
});

describe('le premier commentaire suit la même règle (X1-01)', () => {
  it('compte déconnecté juste après la publication : le commentaire ne part pas et reste à poster à la main', async () => {
    const s = await scene('auto');
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON, first_comment: 'Le lien du guide' });
    const publish = s.linkedin.publish.bind(s.linkedin);
    s.linkedin.publish = async (token, request) => {
      const result = await publish(token, request);
      await disconnectAccount(db, s.holderId, s.accountId, minutes(1));
      return result;
    };
    await runPublicationTick(s.deps(minutes(1)));
    expect(s.linkedin.published).toHaveLength(1);
    expect(s.linkedin.comments).toHaveLength(0);
    expect(await row(postId)).toMatchObject({ status: 'publie', first_comment_status: 'skipped' });
    const alert = await asSystem(db, (trx) => trx.selectFrom('notifications').select('user_id').where('kind', '=', 'commentaire_echec').where(sql<string>`payload ->> 'postId'`, '=', postId).execute());
    expect(alert.length).toBeGreaterThan(0);
  });

  it('sans changement : le commentaire validé part', async () => {
    const s = await scene('auto');
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON, first_comment: 'Le lien du guide' });
    await runPublicationTick(s.deps(minutes(1)));
    expect(s.linkedin.comments.map((comment) => comment.text)).toEqual(['Le lien du guide']);
    expect((await row(postId)).first_comment_status).toBe('posted');
  });
});

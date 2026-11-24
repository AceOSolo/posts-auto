/**
 * X1-01 : l'e-mail de publication manuelle est un envoi comme un autre. Juste avant qu'il parte,
 * la règle unique de départ s'applique sous le verrou du post.
 */
import { randomBytes } from 'node:crypto';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { FakeLinkedIn } from '@posts-auto/linkedin';
import { ConsoleMailer, MailError, type MailMessage, type Mailer, decidePost, declarePublished, disconnectAccount, editPostText, getPostDetail, retryPublication, undoRefusal } from '@posts-auto/services';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MemoryMediaStore } from '../media/media-store.ts';
import { runEmailDispatch } from '../notifications/email-dispatch.ts';
import { TokenCipher } from '../secrets/token-cipher.ts';
import { MANUAL_ORDER_UNCERTAIN, MANUAL_ORDER_UNCERTAIN_STATUS, MANUAL_SEND_LEASE_MINUTES, runPublicationTick } from './publication.ts';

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

  it('un refus pendant l’envoi reçoit la raison exacte : il ne peut pas annuler un e-mail déjà parti', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    let refusal: Promise<unknown> = Promise.resolve();
    const mailer: Mailer = {
      send: async () => {
        refusal = decidePost(db, s.holderId, postId, { type: 'refuse', reason: 'mauvais_moment' }, minutes(2)).catch((error: { code?: string }) => error.code);
        await refusal;
      },
    };
    await dispatch(minutes(2), mailer);
    expect(await refusal).toBe('envoi_en_cours');
    expect((await row(postId)).status).toBe('publie');
  });

  it('e-mail refusé par le fournisseur puis déconnexion : le nouvel essai ne part pas', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    await dispatch(minutes(2), { send: () => Promise.reject(new MailError('Limite d’envoi atteinte', true, { provedNotSent: true })) });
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

});

describe('une seule personne reçoit l’ordre de publier (Y1-03)', () => {
  const orders = (id: string) =>
    asSystem(db, (trx) =>
      trx
        .selectFrom('notifications')
        .select(['user_id', 'channel', 'kind'])
        .where('kind', 'in', ['publication_manuelle', 'publication_manuelle_info'])
        .where(sql<string>`payload ->> 'postId'`, '=', id)
        .execute(),
    );
  const emailed = async (id: string) => (await orders(id)).filter((order) => order.channel === 'email' && order.kind === 'publication_manuelle').map((order) => order.user_id);
  const informed = async (id: string) => (await orders(id)).filter((order) => order.kind === 'publication_manuelle_info').map((order) => order.user_id).sort();

  async function page() {
    const org = await createOrganization(db);
    const workspaceId = org.workspaceIds[0] as string;
    const firstAdmin = await createUser(db, 'admin-1');
    const secondAdmin = await createUser(db, 'admin-2');
    const contact = await createUser(db, 'contact');
    const later = await createUser(db, 'contact-2');
    await addMember(db, workspaceId, firstAdmin, 'admin');
    await addMember(db, workspaceId, secondAdmin, 'admin');
    await addMember(db, workspaceId, contact, 'contributor');
    await addMember(db, workspaceId, later, 'contributor');
    const accountId = await createAccount(db, workspaceId, { kind: 'page', status: 'connected', publish_mode: 'manual', holder_user_id: null });
    const go = async (at = minutes(1)) => {
      const postId = await createPost(db, workspaceId, accountId, { status: 'valide', scheduled_at: NOON });
      await runPublicationTick({ db, linkedin: new FakeLinkedIn(), media: new MemoryMediaStore(), cipher, clock: () => at });
      return postId;
    };
    return { orgId: org.orgId, workspaceId, accountId, firstAdmin, secondAdmin, contact, later, go };
  }
  const delegate = (accountId: string, workspaceId: string, userId: string, created: Date) =>
    asSystem(db, (trx) => trx.insertInto('account_delegates').values({ account_id: accountId, workspace_id: workspaceId, user_id: userId, created_at: created }).execute());

  it('avec un titulaire : lui seul, et personne d’autre n’est dérangé', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    expect(await emailed(postId)).toEqual([s.holderId]);
    expect(await informed(postId)).toEqual([]);
  });

  it('sans titulaire : le premier délégué désigné, les autres sont seulement informés', async () => {
    const s = await page();
    await delegate(s.accountId, s.workspaceId, s.later, new Date('2026-11-02T00:00:00Z'));
    await delegate(s.accountId, s.workspaceId, s.contact, new Date('2026-11-01T00:00:00Z'));
    const postId = await s.go();
    expect(await emailed(postId)).toEqual([s.contact]);
    expect(await informed(postId)).toEqual(expect.arrayContaining([s.firstAdmin, s.secondAdmin, s.later]));
    expect(await informed(postId)).not.toContain(s.contact);

    const mailer = new ConsoleMailer();
    await dispatch(minutes(2), mailer);
    const sent = manualMails(mailer, postId);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('seule personne chargée de le publier');
    expect((await row(postId)).status).toBe('publie');
  });

  it('un lecteur coché comme délégué ne reçoit pas l’ordre', async () => {
    const s = await page();
    const viewer = await createUser(db, 'lecteur');
    await addMember(db, s.workspaceId, viewer, 'viewer');
    await delegate(s.accountId, s.workspaceId, viewer, new Date('2026-10-01T00:00:00Z'));
    const postId = await s.go();
    expect(await emailed(postId)).toEqual([s.firstAdmin]);
  });

  it('sans titulaire ni délégué : l’administrateur le plus ancien', async () => {
    const s = await page();
    await asSystem(db, (trx) => trx.updateTable('workspace_members').set({ created_at: new Date('2026-01-01T00:00:00Z') }).where('workspace_id', '=', s.workspaceId).where('user_id', '=', s.secondAdmin).execute());
    const postId = await s.go();
    expect(await emailed(postId)).toEqual([s.secondAdmin]);
    expect(await informed(postId)).toContain(s.firstAdmin);
  });

  it('sans administrateur : le propriétaire de l’organisation', async () => {
    const s = await page();
    const owner = await createUser(db, 'proprietaire');
    await asSystem(db, async (trx) => {
      await trx.deleteFrom('workspace_members').where('workspace_id', '=', s.workspaceId).where('role', '=', 'admin').execute();
      await trx.deleteFrom('org_members').where('org_id', '=', s.orgId).execute();
      await trx.insertInto('org_members').values({ org_id: s.orgId, user_id: owner, role: 'owner' }).execute();
    });
    const postId = await s.go();
    expect(await emailed(postId)).toEqual([owner]);
  });

  it('la base refuse un second ordre pour un même départ', async () => {
    const s = await page();
    const postId = await s.go();
    const { manual_send_id: sendId } = await row(postId);
    await expect(
      asSystem(db, (trx) =>
        trx
          .insertInto('notifications')
          .values({ user_id: s.secondAdmin, workspace_id: s.workspaceId, kind: 'publication_manuelle', channel: 'email', payload: JSON.stringify({ postId, sendId, publisherId: s.secondAdmin }) })
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('un ancien ordre en double encore en file ne part pas une fois le post publié', async () => {
    const s = await page();
    const postId = await s.go();
    const { manual_send_id: sendId } = await row(postId);
    // Ligne d'avant ce correctif : sans destinataire désigné, l'index ne la concerne pas.
    await asSystem(db, (trx) =>
      trx
        .insertInto('notifications')
        .values({ user_id: s.secondAdmin, workspace_id: s.workspaceId, kind: 'publication_manuelle', channel: 'email', payload: JSON.stringify({ postId, sendId, accountName: 'Page', body: 'Texte', images: 0 }) })
        .execute(),
    );
    const mailer = new ConsoleMailer();
    await dispatch(minutes(2), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(1);
    expect((await row(postId)).status).toBe('publie');
    expect((await orders(postId)).filter((order) => order.channel === 'in_app' && order.kind === 'publication_manuelle')).toHaveLength(1);
  });

  it('un départ annulé retire aussi l’information donnée aux autres', async () => {
    const s = await page();
    const postId = await s.go();
    expect((await informed(postId)).length).toBeGreaterThan(0);
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ status: 'paused' }).where('id', '=', s.accountId).execute());
    await dispatch(minutes(2));
    expect(await informed(postId)).toEqual([]);
  });
});

describe('un ordre de publier n’est jamais envoyé deux fois (Z1-04)', () => {
  const attempts = (id: string) => asSystem(db, (trx) => trx.selectFrom('publish_attempts').select(['outcome', 'finished_at']).where('post_id', '=', id).orderBy('attempt').execute());
  const orderStatus = async (id: string) => (await mails(id)).filter((mail) => mail.channel === 'email').map((mail) => mail.delivery_status);
  const alertsFor = (id: string) =>
    asSystem(db, (trx) => trx.selectFrom('notifications').select(['user_id', 'channel', 'payload']).where('kind', '=', 'publication_erreur').where(sql<string>`payload ->> 'postId'`, '=', id).execute());
  /** La base est partagée entre les tests : seul l'ordre de ce post subit la panne simulée. */
  const isOrder = (message: MailMessage, id: string) => message.tag === 'publication_manuelle' && message.text.includes(id);
  /** Le fournisseur accepte l'e-mail, mais sa réponse se perd. */
  const lostResponse = (id: string) => {
    const received: MailMessage[] = [];
    const mailer: Mailer = {
      send: async (message) => {
        if (!isOrder(message, id)) return;
        received.push(message);
        throw new MailError('Brevo injoignable : délai dépassé', true);
      },
    };
    return { received, mailer };
  };

  it('l’intention d’envoi est écrite et validée avant l’appel au fournisseur', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    let during: { orders: readonly (string | null)[]; running: number } | null = null;
    await dispatch(minutes(2), {
      send: async (message) => {
        if (!isOrder(message, postId)) return;
        // Lu depuis une autre connexion : seul ce qui est validé est visible.
        during = { orders: await orderStatus(postId), running: (await attempts(postId)).filter((attempt) => attempt.finished_at === null).length };
      },
    });
    expect(during).toEqual({ orders: ['sending'], running: 1 });
    expect(await orderStatus(postId)).toEqual(['sent']);
    expect((await attempts(postId)).map((attempt) => attempt.outcome)).toEqual(['published']);
    expect((await row(postId)).status).toBe('publie');
  });

  it('réponse perdue : pas de renvoi, issue incertaine, la personne désignée est prévenue', async () => {
    const s = await scene();
    const admin = await createUser(db, 'admin');
    await addMember(db, s.workspaceId, admin, 'admin');
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    const lost = lostResponse(postId);
    await dispatch(minutes(2), lost.mailer);
    await runPublicationTick(s.deps(minutes(3)));
    await dispatch(minutes(3), lost.mailer);
    await runPublicationTick(s.deps(minutes(30)));
    await dispatch(minutes(30), lost.mailer);

    expect(lost.received).toHaveLength(1);
    expect(await orderStatus(postId)).toEqual(['unknown']);
    expect(await row(postId)).toMatchObject({ status: 'erreur', last_error: MANUAL_ORDER_UNCERTAIN_STATUS, published_at: null });
    expect((await attempts(postId)).map((attempt) => attempt.outcome)).toEqual(['unknown']);
    const alerts = await alertsFor(postId);
    expect(alerts.filter((alert) => alert.channel === 'email').map((alert) => alert.user_id)).toEqual([s.holderId]);
    expect(alerts.filter((alert) => alert.channel === 'in_app').map((alert) => alert.user_id)).toEqual(expect.arrayContaining([s.holderId, admin]));
    expect(alerts[0]?.payload).toMatchObject({ uncertain: true });
    // La consigne « votre messagerie » ne va qu'à la personne qui a reçu l'ordre.
    for (const alert of alerts) expect(alert.payload).toMatchObject({ message: alert.user_id === s.holderId ? MANUAL_ORDER_UNCERTAIN : MANUAL_ORDER_UNCERTAIN_STATUS });
  });

  it('issue incertaine : seule la personne qui a reçu l’ordre peut demander un renvoi (Q1-02)', async () => {
    const s = await scene();
    const admin = await createUser(db, 'admin');
    await addMember(db, s.workspaceId, admin, 'admin');
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    await dispatch(minutes(2), lostResponse(postId).mailer);

    expect((await getPostDetail(db, admin, postId, minutes(3))).uncertainRecipient).toEqual({ name: expect.any(String), isMe: false });
    expect((await getPostDetail(db, s.holderId, postId, minutes(3))).uncertainRecipient).toMatchObject({ isMe: true });
    await expect(retryPublication(db, admin, postId, minutes(3), { confirmedAbsent: true })).rejects.toMatchObject({ code: 'renvoi_destinataire' });
    expect((await row(postId)).status).toBe('erreur');

    // Le destinataire décide : un seul nouvel ordre, qui dit remplacer le précédent.
    await retryPublication(db, s.holderId, postId, minutes(3), { confirmedAbsent: true });
    await runPublicationTick(s.deps(minutes(3)));
    const mailer = new ConsoleMailer();
    await dispatch(minutes(4), mailer);
    const resent = manualMails(mailer, postId);
    expect(resent).toHaveLength(1);
    expect(resent[0]?.text).toContain('remplace un envoi précédent');
    expect((await row(postId)).status).toBe('publie');
  });

  it('issue incertaine, destinataire sans accès : l’administrateur reprend la main (Q1-02)', async () => {
    const s = await scene();
    const admin = await createUser(db, 'admin');
    await addMember(db, s.workspaceId, admin, 'admin');
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    await dispatch(minutes(2), lostResponse(postId).mailer);
    await asSystem(db, async (trx) => {
      await trx.updateTable('social_accounts').set({ holder_user_id: null }).where('id', '=', s.accountId).execute();
      await trx.deleteFrom('workspace_members').where('workspace_id', '=', s.workspaceId).where('user_id', '=', s.holderId).execute();
    });
    expect((await getPostDetail(db, admin, postId, minutes(3))).uncertainRecipient).toBeNull();
    expect(await retryPublication(db, admin, postId, minutes(3), { confirmedAbsent: true })).toBe('en_publication');
  });

  it('passage d’envoi long : l’ordre parti n’est pas déclaré incertain (Q1-03)', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    // Le passage commence à F+1 ; l'ordre n'est atteint que 7 minutes plus tard, et la file de
    // publication tourne pendant son envoi.
    let calls = 0;
    const clock = () => (calls++ === 0 ? minutes(1) : minutes(8));
    let during: string[] = [];
    await runEmailDispatch({
      db,
      appUrl: 'https://app.test',
      clock,
      mailer: {
        send: async (message) => {
          if (isOrder(message, postId)) during = (await runPublicationTick(s.deps(minutes(8.5)))).uncertain;
        },
      },
    });
    expect(during).not.toContain(postId);
    expect(await row(postId)).toMatchObject({ status: 'publie' });
    expect((await alertsFor(postId)).filter((alert) => alert.channel === 'email')).toHaveLength(0);
  });

  it('worker arrêté entre l’envoi et l’enregistrement : pas de renvoi, issue incertaine', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    let accepted: () => void = () => {};
    const inProvider = new Promise<void>((resolve) => {
      accepted = resolve;
    });
    // Le fournisseur a pris l'e-mail ; le processus ne reviendra jamais de cet appel.
    void dispatch(minutes(2), {
      send: (message) => {
        if (!isOrder(message, postId)) return Promise.resolve();
        accepted();
        return new Promise<void>(() => {});
      },
    });
    await inProvider;
    expect(await orderStatus(postId)).toEqual(['sending']);

    // Pendant le verrou, personne ne renvoie ; à son expiration, la reprise conclut à l'incertain.
    const second = new ConsoleMailer();
    await dispatch(minutes(3), second);
    expect((await runPublicationTick(s.deps(minutes(3)))).uncertain).toEqual([]);
    const recovered = await runPublicationTick(s.deps(minutes(2 + MANUAL_SEND_LEASE_MINUTES + 1)));
    expect(recovered.uncertain).toEqual([postId]);
    await dispatch(minutes(30), second);

    expect(manualMails(second, postId)).toHaveLength(0);
    expect(await orderStatus(postId)).toEqual(['unknown']);
    expect(await row(postId)).toMatchObject({ status: 'erreur', last_error: MANUAL_ORDER_UNCERTAIN_STATUS });
    expect((await alertsFor(postId)).some((alert) => alert.channel === 'email' && alert.user_id === s.holderId)).toBe(true);
  });

  it('« Il est bien en ligne » clôt le post, sans nouvel ordre', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    await dispatch(minutes(2), lostResponse(postId).mailer);
    expect((await getPostDetail(db, s.holderId, postId, minutes(3))).uncertain).toBe(true);
    await declarePublished(db, s.holderId, postId, '', minutes(3));
    const after = new ConsoleMailer();
    await runPublicationTick(s.deps(minutes(4)));
    await dispatch(minutes(4), after);
    expect(manualMails(after, postId)).toHaveLength(0);
    expect(await row(postId)).toMatchObject({ status: 'publie', published_declared: true });
  });

  it('republier exige la confirmation, puis envoie un seul nouvel ordre', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    await dispatch(minutes(2), lostResponse(postId).mailer);
    await expect(retryPublication(db, s.holderId, postId, minutes(3))).rejects.toMatchObject({ code: 'confirmation_republication' });

    await retryPublication(db, s.holderId, postId, minutes(3), { confirmedAbsent: true });
    await runPublicationTick(s.deps(minutes(3)));
    const mailer = new ConsoleMailer();
    await dispatch(minutes(4), mailer);
    await runPublicationTick(s.deps(minutes(5)));
    await dispatch(minutes(5), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(1);
    expect((await row(postId)).status).toBe('publie');
  });

  it('refus explicite du fournisseur : rien n’est parti, le nouvel essai porte un seul ordre', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    await dispatch(minutes(2), { send: (message) => (isOrder(message, postId) ? Promise.reject(new MailError('Limite d’envoi', true, { provedNotSent: true })) : Promise.resolve()) });
    expect(await row(postId)).toMatchObject({ status: 'en_publication', publish_lease_until: null });
    expect(await orderStatus(postId)).toEqual([null]);
    const mailer = new ConsoleMailer();
    await dispatch(minutes(3), mailer);
    expect(manualMails(mailer, postId)).toHaveLength(1);
    expect((await attempts(postId)).map((attempt) => attempt.outcome)).toEqual(['not_created', 'published']);
    expect((await row(postId)).status).toBe('publie');
  });

  it('une erreur inattendue du client d’e-mail vaut une issue inconnue', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { status: 'valide', scheduled_at: NOON });
    await runPublicationTick(s.deps(minutes(1)));
    await dispatch(minutes(2), { send: (message) => (isOrder(message, postId) ? Promise.reject(new Error('Socket fermé')) : Promise.resolve()) });
    expect(await orderStatus(postId)).toEqual(['unknown']);
    expect((await row(postId)).status).toBe('erreur');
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

/**
 * X2-02 : un compte sans validateur ne fait rien disparaître en silence. Rappels, reports et
 * abandons vont aux administrateurs, avec l'action utile : choisir qui valide.
 */
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { ConsoleMailer, changeMemberRole, listWorkspaceAccounts, memberRemovalImpact, notificationMail, removeMember, setDelegates } from '@posts-auto/services';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runEmailDispatch } from '../notifications/email-dispatch.ts';
import { runValidationReminders } from '../notifications/reminders.ts';
import { runRescheduleTick } from './reschedule-job.ts';

let db: Database;
const NOON = new Date('2026-11-17T11:00:00Z');
const hours = (n: number) => new Date(NOON.getTime() + n * 3_600_000);

beforeAll(async () => {
  db = await openTestDatabase();
});
afterAll(() => closeTestDatabase(db));

async function agency() {
  const org = await createOrganization(db);
  const workspaceId = org.workspaceIds[0] as string;
  const admin = await createUser(db, 'lea');
  const contact = await createUser(db, 'contact');
  await addMember(db, workspaceId, admin, 'admin');
  await addMember(db, workspaceId, contact, 'contributor');
  const pageId = await createAccount(db, workspaceId, { kind: 'page', holder_user_id: null, display_name: 'Boulangerie', status: 'connected' });
  await asSystem(db, (trx) => trx.insertInto('account_delegates').values({ account_id: pageId, workspace_id: workspaceId, user_id: contact }).execute());
  return { workspaceId, admin, contact, pageId, orgId: org.orgId };
}

const notes = (kind: string, postId: string) =>
  asSystem(db, (trx) => trx.selectFrom('notifications').select(['user_id', 'channel', 'payload']).where('kind', '=', kind).where(sql<string>`payload ->> 'postId'`, '=', postId).execute());
const accountNotes = (accountId: string) =>
  asSystem(db, (trx) => trx.selectFrom('notifications').select(['user_id', 'channel']).where('kind', '=', 'compte_sans_validateur').where(sql<string>`payload ->> 'accountId'`, '=', accountId).execute());

describe('retirer le dernier validateur (X2-02)', () => {
  it('le retrait l’annonce avant, puis alerte les administrateurs', async () => {
    const s = await agency();
    expect(await memberRemovalImpact(db, s.admin, s.workspaceId, s.contact)).toMatchObject({ withoutValidator: ['Boulangerie'] });
    expect(await removeMember(db, s.admin, s.workspaceId, s.contact, NOON)).toMatchObject({ withoutValidator: ['Boulangerie'] });
    const alerts = await accountNotes(s.pageId);
    expect(alerts.map((a) => a.channel).sort()).toEqual(expect.arrayContaining(['email', 'in_app']));
    expect(new Set(alerts.map((a) => a.user_id)).has(s.admin)).toBe(true);
    expect((await listWorkspaceAccounts(db, s.admin, s.workspaceId)).find((a) => a.id === s.pageId)).toMatchObject({ hasValidator: false });
  });

  it('un autre validateur reste : pas d’alerte', async () => {
    const s = await agency();
    const other = await createUser(db, 'autre');
    await addMember(db, s.workspaceId, other, 'contributor');
    await setDelegates(db, s.admin, s.pageId, [s.contact, other], NOON);
    expect(await removeMember(db, s.admin, s.workspaceId, s.contact, NOON)).toMatchObject({ withoutValidator: [] });
    expect(await accountNotes(s.pageId)).toEqual([]);
    expect((await listWorkspaceAccounts(db, s.admin, s.workspaceId)).find((a) => a.id === s.pageId)).toMatchObject({ hasValidator: true });
  });

  it('vider la liste des validateurs ou passer le dernier en lecteur alerte aussi', async () => {
    const emptied = await agency();
    await setDelegates(db, emptied.admin, emptied.pageId, [], NOON);
    expect((await accountNotes(emptied.pageId)).length).toBeGreaterThan(0);

    const demoted = await agency();
    await changeMemberRole(db, demoted.admin, demoted.workspaceId, demoted.contact, 'viewer', NOON);
    expect((await accountNotes(demoted.pageId)).length).toBeGreaterThan(0);
  });
});

describe('un post sans personne pour décider (X2-02)', () => {
  async function orphanPost(values: Parameters<typeof createPost>[3] = {}) {
    const s = await agency();
    await asSystem(db, (trx) => trx.deleteFrom('account_delegates').where('account_id', '=', s.pageId).execute());
    const postId = await createPost(db, s.workspaceId, s.pageId, { scheduled_at: NOON, ...values });
    return { ...s, postId };
  }

  it('le rappel va aux administrateurs, sans lien de validation', async () => {
    const s = await orphanPost();
    await runValidationReminders({ db, clock: () => hours(-2) });
    const reminder = await notes('rappel_validation', s.postId);
    expect(reminder.some((n) => n.user_id === s.admin)).toBe(true);
    expect(reminder[0]?.payload).toMatchObject({ noDecider: true, workspaceId: s.workspaceId });

    const mailer = new ConsoleMailer();
    await runEmailDispatch({ db, mailer, appUrl: 'https://app.test', clock: () => hours(-2) });
    const sent = mailer.sent.filter((mail) => mail.tag === 'rappel_validation');
    expect(sent.length).toBeGreaterThan(0);
    expect(sent[0]?.text).toContain('Choisir qui valide');
    expect(sent[0]?.text).not.toContain('/valider/');
    expect(await asSystem(db, (trx) => trx.selectFrom('approval_links').select('token_hash').where('post_id', '=', s.postId).execute())).toEqual([]);
  });

  it('le report alerte les administrateurs par e-mail, même dans la semaine', async () => {
    const s = await orphanPost();
    const report = await runRescheduleTick({ db, clock: () => hours(2) });
    expect(report.moved).toContain(s.postId);
    const moved = await notes('post_replanifie', s.postId);
    expect(moved.filter((n) => n.user_id === s.admin).map((n) => n.channel).sort()).toEqual(['email', 'in_app']);
    expect(moved[0]?.payload).toMatchObject({ noDecider: true });
  });

  it('l’abandon alerte les administrateurs', async () => {
    const s = await orphanPost({ must_publish_by: hours(1) });
    const report = await runRescheduleTick({ db, clock: () => hours(3) });
    expect(report.abandoned).toContain(s.postId);
    const out = await notes('post_abandonne', s.postId);
    expect(out.some((n) => n.user_id === s.admin)).toBe(true);
    expect(out[0]?.payload).toMatchObject({ noDecider: true });
  });

  it('avec un validateur, rien ne change : seuls ceux qui décident sont prévenus', async () => {
    const s = await agency();
    const postId = await createPost(db, s.workspaceId, s.pageId, { scheduled_at: NOON });
    await runRescheduleTick({ db, clock: () => hours(2) });
    const moved = await notes('post_replanifie', postId);
    expect(new Set(moved.map((n) => n.user_id))).toEqual(new Set([s.contact]));
    expect(moved[0]?.payload).not.toHaveProperty('noDecider');
  });

  it('l’e-mail d’alerte renvoie vers la page des comptes', () => {
    const mail = notificationMail('compte_sans_validateur', { accountName: 'Boulangerie', workspaceId: 'ws-1' }, { appUrl: 'https://app.test', recipientName: 'Léa', timeZone: 'Europe/Paris', now: NOON });
    expect(mail?.subject).toContain('Personne ne valide plus Boulangerie');
    expect(mail?.text).toContain('https://app.test/comptes/ws-1');
  });
});

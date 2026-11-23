import { type Database, asSystem } from '@posts-auto/db';
import {
  closeTestDatabase,
  createAccount,
  createOrganization,
  createPost,
  createUser,
  openTestDatabase,
} from '@posts-auto/db/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeSlot, runRescheduleTick } from './reschedule-job.ts';

let db: Database;
beforeAll(async () => {
  db = await openTestDatabase();
});
afterAll(() => closeTestDatabase(db));

// Mardi 17 novembre 2026, 12h00 à Paris = 11:00 UTC.
const NOON = new Date('2026-11-17T11:00:00Z');
const minutes = (n: number) => new Date(NOON.getTime() + n * 60_000);

async function scene() {
  const org = await createOrganization(db);
  const workspaceId = org.workspaceIds[0] as string;
  const holderId = await createUser(db, 'titulaire');
  const accountId = await createAccount(db, workspaceId, { holder_user_id: holderId });
  return { workspaceId, accountId, holderId };
}

const row = (id: string) => asSystem(db, (trx) => trx.selectFrom('posts').selectAll().where('id', '=', id).executeTakeFirstOrThrow());

describe('replanification des posts non validés (RÈG-08 à RÈG-11)', () => {
  it('laisse une heure au titulaire avant de décaler (REC-06)', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { scheduled_at: NOON });
    const report = await runRescheduleTick({ db, clock: () => minutes(45) });
    expect(report.moved).not.toContain(postId);
    expect((await row(postId)).scheduled_at.toISOString()).toBe(NOON.toISOString());
  });

  it('décale au lendemain même heure, compte la replanification et prévient le titulaire (REC-07)', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { scheduled_at: NOON });
    const report = await runRescheduleTick({ db, clock: () => minutes(61) });
    expect(report.moved).toContain(postId);

    const post = await row(postId);
    expect(post).toMatchObject({ status: 'a_valider', reschedule_count: 1, week_start: '2026-11-16' });
    expect(post.scheduled_at.toISOString()).toBe('2026-11-18T11:00:00.000Z'); // mercredi 12h00
    expect(post.original_scheduled_at?.toISOString()).toBe(NOON.toISOString());

    const history = await asSystem(db, (trx) =>
      trx.selectFrom('post_status_history').select('reason').where('post_id', '=', postId).executeTakeFirstOrThrow(),
    );
    expect(history.reason).toBe('Replanifié faute de validation : mardi 17 novembre à 12:00 → mercredi 18 novembre à 12:00 (RÈG-08)');

    const notification = await asSystem(db, (trx) =>
      trx.selectFrom('notifications').select(['user_id', 'kind', 'payload']).where('user_id', '=', s.holderId).executeTakeFirstOrThrow(),
    );
    expect(notification).toMatchObject({ kind: 'post_replanifie', payload: { postId, movedToAnotherWeek: false } });
  });

  it('passe un post du vendredi au lundi suivant en mettant à jour sa semaine', async () => {
    const s = await scene();
    const friday = new Date('2026-11-20T11:00:00Z');
    const postId = await createPost(db, s.workspaceId, s.accountId, { scheduled_at: friday });
    await runRescheduleTick({ db, clock: () => new Date('2026-11-20T12:30:00Z') });
    const post = await row(postId);
    expect(post.scheduled_at.toISOString()).toBe('2026-11-23T11:00:00.000Z');
    expect(post.week_start).toBe('2026-11-23');
  });

  it('abandonne au-delà de 5 replanifications et prévient le titulaire (RÈG-10)', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { scheduled_at: NOON, reschedule_count: 5 });
    const report = await runRescheduleTick({ db, clock: () => minutes(61) });
    expect(report.abandoned).toContain(postId);
    expect((await row(postId)).status).toBe('abandonne');
  });

  it('ne touche ni les posts validés, ni ceux dont le créneau n’est pas passé', async () => {
    const s = await scene();
    const validated = await createPost(db, s.workspaceId, s.accountId, { scheduled_at: NOON, status: 'valide' });
    const future = await createPost(db, s.workspaceId, s.accountId, { scheduled_at: minutes(24 * 60) });
    const report = await runRescheduleTick({ db, clock: () => minutes(61) });
    expect(report.moved).not.toContain(validated);
    expect(report.moved).not.toContain(future);
  });

  it('abandon et changement de semaine : e-mail et application, au titulaire et à la déléguée (A2-14)', async () => {
    const s = await scene();
    const delegate = await createUser(db, 'deleguee');
    await asSystem(db, (trx) => trx.insertInto('account_delegates').values({ account_id: s.accountId, workspace_id: s.workspaceId, user_id: delegate }).execute());
    const friday = await createPost(db, s.workspaceId, s.accountId, { scheduled_at: new Date('2026-11-20T11:00:00Z') });
    await runRescheduleTick({ db, clock: () => new Date('2026-11-20T12:30:00Z') });
    const worn = await createPost(db, s.workspaceId, s.accountId, { scheduled_at: new Date('2026-11-24T11:00:00Z'), reschedule_count: 5 });
    await runRescheduleTick({ db, clock: () => new Date('2026-11-24T12:30:00Z') });
    const sent = (postId: string, kind: string) =>
      asSystem(db, (trx) => trx.selectFrom('notifications').select(['user_id', 'channel']).where('kind', '=', kind).where(sql<string>`payload ->> 'postId'`, '=', postId).execute());
    for (const rows of [await sent(friday, 'post_replanifie'), await sent(worn, 'post_abandonne')]) {
      expect(new Set(rows.map((r) => r.user_id))).toEqual(new Set([s.holderId, delegate]));
      expect(new Set(rows.map((r) => r.channel))).toEqual(new Set(['email', 'in_app']));
    }
  });

  it('un report dans la semaine reste une notification de l’application', async () => {
    const s = await scene();
    const postId = await createPost(db, s.workspaceId, s.accountId, { scheduled_at: NOON });
    await runRescheduleTick({ db, clock: () => minutes(61) });
    const rows = await asSystem(db, (trx) => trx.selectFrom('notifications').select('channel').where('kind', '=', 'post_replanifie').where(sql<string>`payload ->> 'postId'`, '=', postId).execute());
    expect(rows.map((r) => r.channel)).toEqual(['in_app']);
  });

  it('suspension, impayé ou compte en pause : aucun report, le post n’est pas abandonné (A2-15)', async () => {
    const suspended = await scene();
    await asSystem(db, async (trx) => {
      const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', suspended.workspaceId).executeTakeFirstOrThrow();
      await trx.insertInto('org_suspensions').values({ org_id: ws.org_id, reason: 'Contrôle', suspended_at: NOON }).execute();
    });
    const held = await createPost(db, suspended.workspaceId, suspended.accountId, { scheduled_at: NOON, reschedule_count: 5 });
    const unpaid = await scene();
    await asSystem(db, async (trx) => {
      const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', unpaid.workspaceId).executeTakeFirstOrThrow();
      await trx.updateTable('organizations').set({ status: 'suspended' }).where('id', '=', ws.org_id).execute();
    });
    const heldUnpaid = await createPost(db, unpaid.workspaceId, unpaid.accountId, { scheduled_at: NOON, reschedule_count: 5 });
    const paused = await scene();
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ status: 'paused' }).where('id', '=', paused.accountId).execute());
    const heldPaused = await createPost(db, paused.workspaceId, paused.accountId, { scheduled_at: NOON, reschedule_count: 5 });

    const report = await runRescheduleTick({ db, clock: () => minutes(61) });
    for (const postId of [held, heldUnpaid, heldPaused]) {
      expect(report.abandoned).not.toContain(postId);
      expect(report.moved).not.toContain(postId);
      expect(await row(postId)).toMatchObject({ status: 'a_valider', reschedule_count: 5 });
    }
  });

  it('formate un créneau en français dans le fuseau de l’espace', () => {
    expect(describeSlot(new Date('2026-10-20T10:00:00Z'), 'Europe/Paris')).toBe('mardi 20 octobre à 12:00');
  });
});

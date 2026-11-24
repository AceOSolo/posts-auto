import { FakeModel, ModelError } from '@posts-auto/ai';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { ensureGalleryTemplates } from '@posts-auto/services';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GuardedModel } from '../generation/ai-guard.ts';
import { type MediaStore, MemoryMediaStore } from '../media/media-store.ts';
import { runVisualTick } from './visual-job.ts';

const NOW = new Date('2026-11-23T09:00:00Z');
const media = {} as MediaStore;
let db: Database;

beforeAll(async () => {
  db = await openTestDatabase();
});
afterAll(() => closeTestDatabase(db));

async function postWithTask(scheduledAt: string) {
  const org = await createOrganization(db);
  const ws = org.workspaceIds[0] as string;
  const account = await createAccount(db, ws, { display_name: 'Compte' });
  const postId = await createPost(db, ws, account, { scheduled_at: new Date(scheduledAt) });
  await asSystem(db, (trx) => trx.insertInto('visual_tasks').values({ post_id: postId, workspace_id: ws, reason: 'redo' }).execute());
  return { orgId: org.orgId, postId };
}
const task = (postId: string) => asSystem(db, (trx) => trx.selectFrom('visual_tasks').select(['attempts', 'lease_until', 'failed_at']).where('post_id', '=', postId).executeTakeFirstOrThrow());

describe('visuel refait sur un post validé (V3-03)', () => {
  it('le post repasse à valider et le titulaire comme la déléguée sont prévenus', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const holder = await createUser(db, 'titulaire');
    const delegate = await createUser(db, 'deleguee');
    await addMember(db, ws, holder, 'contributor');
    await addMember(db, ws, delegate, 'editor');
    const account = await createAccount(db, ws, { display_name: 'Compte', holder_user_id: holder });
    const postId = await createPost(db, ws, account, { status: 'valide', scheduled_at: new Date('2026-11-27T11:00:00Z') });
    await asSystem(db, async (trx) => {
      await trx.insertInto('account_delegates').values({ account_id: account, workspace_id: ws, user_id: delegate }).execute();
      await ensureGalleryTemplates(trx, ws);
      await trx.updateTable('posts').set({ reminders_sent: ['h24'] }).where('id', '=', postId).execute();
      await trx.insertInto('visual_tasks').values({ post_id: postId, workspace_id: ws, reason: 'new', photo_mode: 'none', requested_by: holder }).execute();
    });

    const report = await runVisualTick({ db, model: new FakeModel(), media: new MemoryMediaStore(), clock: () => NOW });

    expect(report.done).toContain(postId);
    const row = await asSystem(db, (trx) => trx.selectFrom('posts').select(['status', 'reminders_sent']).where('id', '=', postId).executeTakeFirstOrThrow());
    expect(row).toEqual({ status: 'a_valider', reminders_sent: [] });
    const alerts = await asSystem(db, (trx) =>
      trx.selectFrom('notifications').select(['user_id', 'channel', 'payload']).where('kind', '=', 'post_a_revalider').where(sql<string>`payload ->> 'postId'`, '=', postId).execute(),
    );
    expect(new Set(alerts.map((a) => a.user_id))).toEqual(new Set([holder, delegate]));
    expect(new Set(alerts.map((a) => a.channel))).toEqual(new Set(['email', 'in_app']));
    expect(alerts[0]?.payload).toMatchObject({ cause: 'visuel' });
  });
});

describe('post « à modifier » (Q1-01)', () => {
  it('la demande attend la reprise, sans essai consommé, puis repart sur le post revenu à valider', async () => {
    const { postId } = await postWithTask('2026-11-27T11:00:00Z');
    await asSystem(db, (trx) => trx.updateTable('posts').set({ status: 'modif', decision_note: 'Plus court.' }).where('id', '=', postId).execute());
    const model = new FakeModel();
    const report = await runVisualTick({ db, model, media: new MemoryMediaStore(), clock: () => NOW });
    expect([...report.done, ...report.dropped, ...report.retrying, ...report.failed]).not.toContain(postId);
    expect(await task(postId)).toMatchObject({ attempts: 0, lease_until: null, failed_at: null });
    await asSystem(db, (trx) => trx.updateTable('posts').set({ status: 'a_valider' }).where('id', '=', postId).execute());
    const after = await runVisualTick({ db, model, media: new MemoryMediaStore(), clock: () => NOW });
    expect([...after.done, ...after.retrying, ...after.failed]).toContain(postId);
    await asSystem(db, (trx) => trx.deleteFrom('visual_tasks').where('post_id', '=', postId).execute());
  });
});

describe('visuels à refaire et droit à l’IA', () => {
  it('après l’essai, la tâche attend sans appeler l’IA ni consommer d’essai', async () => {
    const { orgId, postId } = await postWithTask('2026-11-25T11:00:00Z');
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: new Date(NOW.getTime() - 86_400_000) }).where('id', '=', orgId).execute());
    const model = new FakeModel();
    const report = await runVisualTick({ db, model, media, clock: () => NOW });
    expect([...report.done, ...report.retrying, ...report.failed]).not.toContain(postId);
    expect(model.calls).toHaveLength(0);
    expect(await task(postId)).toMatchObject({ attempts: 0, lease_until: null, failed_at: null });
    await asSystem(db, (trx) => trx.deleteFrom('visual_tasks').where('post_id', '=', postId).execute());
  });

  it('plafond de dépenses : la tâche garde ses essais et aucune autre ne part', async () => {
    const { postId } = await postWithTask('2026-11-26T11:00:00Z');
    const capped = new GuardedModel(
      new FakeModel(() => {
        throw new ModelError('quota', 'Plafond de dépenses atteint');
      }),
      db,
      { clock: () => NOW },
    );
    await capped.call({ purpose: 'visual', system: 'S', context: 'C', task: 'T', schema: (await import('zod')).z.object({}) }).catch(() => undefined);
    const model = new FakeModel();
    expect(await runVisualTick({ db, model, media, clock: () => NOW })).toEqual({ done: [], dropped: [], retrying: [], failed: [] });
    expect(model.calls).toHaveLength(0);
    expect(await task(postId)).toMatchObject({ attempts: 0, failed_at: null });
    await asSystem(db, async (trx) => {
      await trx.deleteFrom('ai_service_hold').execute();
      await trx.deleteFrom('visual_tasks').where('post_id', '=', postId).execute();
    });
  });
});

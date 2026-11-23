import { FakeModel, ModelError } from '@posts-auto/ai';
import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createAccount, createOrganization, createPost, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GuardedModel } from '../generation/ai-guard.ts';
import type { MediaStore } from '../media/media-store.ts';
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

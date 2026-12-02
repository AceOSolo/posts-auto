import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createAccount, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { confirmSignup, requestSignup } from '../onboarding/signup.ts';
import { generationStatus } from '../planning/generation.ts';
import { getTemplateLibrary } from '../visuals/templates.ts';
import { allowanceForWorkspace } from './allowance.ts';
import { applyBillingEvent, billingOverview } from './subscriptions.ts';

/** V3-12 : Rédaction, Visuels et Abonnement donnent le même chiffre. */
let db: Database;
let owner: string;
let workspaceId: string;
let orgId: string;
const NOW = new Date('2026-11-20T10:00:00Z');
const allowance = () => asSystem(db, (trx) => allowanceForWorkspace(trx, workspaceId, NOW));

beforeAll(async () => {
  db = await openTestDatabase();
  const request = await requestSignup(db, { termsAccepted: true, email: 'compteurs@exemple.fr', fullName: 'Compteurs', orgName: 'Compteurs SARL', orgKind: 'entreprise' }, NOW);
  if (request.kind !== 'confirm') throw new Error(request.kind);
  const outcome = await confirmSignup(db, request.token, NOW);
  if (!outcome.ok) throw new Error('inscription');
  owner = outcome.session.userId;
  workspaceId = outcome.workspaceId;
  orgId = (await asSystem(db, (trx) => trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow())).org_id;
  await createAccount(db, workspaceId);
  await asSystem(db, async (trx) => {
    await trx.updateTable('plans').set({ stripe_price_monthly: 'price_compteurs', price_monthly_cents: 1000 }).where('key', '=', 'essentiel').execute();
    await trx
      .insertInto('ai_usage')
      .values([
        { workspace_id: workspaceId, provider: 'p', model: 'm', purpose: 'write', kind: 'text', counted_in_quota: true, at: new Date('2026-11-19T10:00:00Z') },
        { workspace_id: workspaceId, provider: 'p', model: 'm', purpose: 'write', kind: 'text', counted_in_quota: true, at: new Date('2026-11-19T10:01:00Z') },
        { workspace_id: workspaceId, provider: 'p', model: 'm', purpose: 'verify', kind: 'text', counted_in_quota: false, at: new Date('2026-11-19T10:02:00Z') },
        { workspace_id: workspaceId, provider: 'p', model: 'm', purpose: 'image', kind: 'image', units: 1, counted_in_quota: true, at: new Date('2026-11-19T10:03:00Z') },
        // 1er novembre, 0 h 30 à Paris : dans le mois de l'espace, pas dans le mois UTC.
        { workspace_id: workspaceId, provider: 'p', model: 'm', purpose: 'image', kind: 'image', units: 1, counted_in_quota: true, at: new Date('2026-10-31T23:30:00Z') },
        // 31 octobre, 23 h 30 à Paris : mois précédent.
        { workspace_id: workspaceId, provider: 'p', model: 'm', purpose: 'image', kind: 'image', units: 1, counted_in_quota: true, at: new Date('2026-10-31T22:30:00Z') },
      ])
      .execute();
  });
});
afterAll(() => closeTestDatabase(db));

describe('compteurs d’usage (V3-12)', () => {
  it('pendant l’essai, les images réelles sont comptées, avec le chiffre de la page Visuels', async () => {
    const quota = await allowance();
    expect(quota).toMatchObject({ mode: 'trial', images: { used: 2, limit: null, remaining: null } });
    expect((await getTemplateLibrary(db, owner, workspaceId, NOW)).imageBudget.used).toBe(2);
    const overview = await billingOverview(db, owner, workspaceId, NOW);
    expect(overview.usage[0]?.allowance.images.used).toBe(2);
  });

  it('pendant l’essai, Rédaction et Abonnement donnent le même nombre de posts', async () => {
    const status = await generationStatus(db, owner, workspaceId, NOW);
    expect(status).toMatchObject({ onTrial: true, month: { countedPosts: 2 }, quota: { used: 2, limit: 10, remaining: 8 } });
    expect((await allowance()).posts.used).toBe(2);
  });

  it('après souscription, Rédaction suit la période du quota, comme Abonnement', async () => {
    await applyBillingEvent(
      db,
      {
        kind: 'subscription',
        eventId: 'evt_compteurs',
        orgId,
        customerId: 'cus_compteurs',
        subscriptionId: 'sub_compteurs',
        priceId: 'price_compteurs',
        quantity: 1,
        status: 'active',
        interval: 'month',
        periodStart: NOW,
        periodEnd: new Date(NOW.getTime() + 30 * 86_400_000),
        cancelAtPeriodEnd: false,
      },
      NOW,
    );
    const quota = await allowance();
    expect(quota).toMatchObject({ mode: 'subscribed', posts: { used: 0 } });
    const status = await generationStatus(db, owner, workspaceId, NOW);
    expect(status.onTrial).toBe(false);
    expect(status.month.countedPosts).toBe(quota.posts.used);
    expect(status.quota).toEqual({ used: quota.posts.used, limit: quota.posts.limit, remaining: quota.posts.remaining });
    expect(status.quota.remaining).toBe(status.quota.limit);
  });
});

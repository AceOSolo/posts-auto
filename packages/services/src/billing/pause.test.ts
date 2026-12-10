import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError } from '../errors.ts';
import { allowanceForWorkspace, isPublicationBlockedByPayment, workspaceMayUseAi, workspaceNotBlockedByPayment } from './allowance.ts';
import { FakeBilling } from './stripe.ts';
import { addMonths, applyBillingEvent, billingOverview, pauseSubscription, resumeSubscription } from './subscriptions.ts';

const NOW = new Date('2026-12-09T09:00:00Z');
let db: Database;
let owner: string;
let orgId: string;
let workspaceId: string;
const billing = new FakeBilling('https://app.exemple.fr');

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  owner = org.ownerId;
  orgId = org.orgId;
  workspaceId = org.workspaceIds[0] as string;
  await asSystem(db, async (trx) => {
    await trx.insertInto('plans').values({ key: 'essentiel-test', name: 'Essentiel', posts_per_account: 16, position: 1, active: true }).onConflict((oc) => oc.column('key').doNothing()).execute();
    await trx.insertInto('subscriptions').values({ org_id: orgId, plan_key: 'essentiel-test', status: 'active', stripe_subscription_id: 'sub_123', current_period_start: NOW, current_period_end: addMonths(NOW, 1) }).execute();
  });
});
afterAll(() => closeTestDatabase(db));

const notBlocked = async (at: Date) =>
  (await asSystem(db, (trx) => trx.selectFrom('workspaces').select(workspaceNotBlockedByPayment('workspaces.id', at).as('ok')).where('id', '=', workspaceId).executeTakeFirstOrThrow())).ok;

describe('pause de l’abonnement (M13)', () => {
  it('même jour, n mois plus tard, fin de mois ramenée au dernier jour', () => {
    expect(addMonths(new Date('2026-12-09T09:00:00Z'), 2).toISOString()).toBe('2027-02-09T09:00:00.000Z');
    expect(addMonths(new Date('2027-01-31T09:00:00Z'), 1).toISOString()).toBe('2027-02-28T09:00:00.000Z');
  });

  it('refuse une durée hors 1 à 3 mois et une personne qui n’est pas propriétaire', async () => {
    await expect(pauseSubscription(db, billing, owner, workspaceId, 6, NOW)).rejects.toMatchObject({ code: 'pause_duree' });
    const editor = await createUser(db, 'editeur');
    await addMember(db, workspaceId, editor, 'editor');
    await expect(pauseSubscription(db, billing, editor, workspaceId, 1, NOW)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('pendant la pause : ni rédaction ni publication ; Stripe suspend le prélèvement', async () => {
    const until = await pauseSubscription(db, billing, owner, workspaceId, 2, NOW);
    expect(until.toISOString()).toBe('2027-02-09T09:00:00.000Z');
    expect(billing.pauses.get('sub_123')?.toISOString()).toBe(until.toISOString());
    const allowance = await asSystem(db, (trx) => allowanceForWorkspace(trx, workspaceId, NOW));
    expect(allowance).toMatchObject({ mode: 'suspended', canPublish: false });
    expect(allowance.reason).toContain('en pause jusqu’au 9 février 2027');
    expect(await asSystem(db, (trx) => isPublicationBlockedByPayment(trx, orgId, NOW))).toBe(true);
    expect(await notBlocked(NOW)).toBe(false);
    expect((await billingOverview(db, owner, workspaceId, NOW)).subscription?.pausedUntil?.toISOString()).toBe(until.toISOString());
  });

  it('reprise automatique à la date prévue', async () => {
    const after = new Date('2027-02-09T10:00:00Z');
    expect(await notBlocked(after)).toBe(true);
    expect((await asSystem(db, (trx) => allowanceForWorkspace(trx, workspaceId, after))).mode).toBe('subscribed');
  });

  it('les tâches de fond ne rédigent pas pendant la pause', async () => {
    const mayUseAi = async (at: Date) =>
      (await asSystem(db, (trx) => trx.selectFrom('workspaces').select(workspaceMayUseAi('workspaces.id', at).as('ok')).where('id', '=', workspaceId).executeTakeFirstOrThrow())).ok;
    expect(await mayUseAi(NOW)).toBe(false);
    expect(await mayUseAi(new Date('2027-02-09T10:00:00Z'))).toBe(true);
  });

  it('reprise anticipée : la pause s’arrête chez Stripe et dans Rostra', async () => {
    await resumeSubscription(db, billing, owner, workspaceId, NOW);
    expect(billing.pauses.get('sub_123')).toBeNull();
    // Aucun renouvellement pendant la pause : la période payée continue, rien n'est refacturé.
    expect(billing.billingRestarts).toEqual([]);
    expect(await notBlocked(NOW)).toBe(true);
    await expect(resumeSubscription(db, billing, owner, workspaceId, NOW)).rejects.toMatchObject({ code: 'pas_en_pause' });
  });

  it('reprise anticipée après un renouvellement annulé pendant la pause : nouvelle période facturée tout de suite', async () => {
    await pauseSubscription(db, billing, owner, workspaceId, 1, NOW);
    // Le renouvellement tombe pendant la pause : Stripe annule sa facture et ouvre la période suivante.
    await asSystem(db, (trx) => trx.updateTable('subscriptions').set({ current_period_start: new Date(NOW.getTime() + 86_400_000) }).where('org_id', '=', orgId).execute());
    await resumeSubscription(db, billing, owner, workspaceId, new Date(NOW.getTime() + 2 * 86_400_000));
    expect(billing.billingRestarts).toEqual(['sub_123']);
  });

  it('un nouvel abonnement ou une résiliation efface la pause', async () => {
    await pauseSubscription(db, billing, owner, workspaceId, 1, NOW);
    const event = { kind: 'subscription', eventId: 'evt_pause_1', orgId, subscriptionId: 'sub_123', customerId: 'cus_pause', status: 'canceled', priceId: 'price_x', interval: 'month', quantity: 1, periodStart: NOW, periodEnd: addMonths(NOW, 1), cancelAtPeriodEnd: false } as const;
    await applyBillingEvent(db, event, NOW);
    const sub = await asSystem(db, (trx) => trx.selectFrom('subscriptions').select(['paused_until', 'paused_at']).where('org_id', '=', orgId).executeTakeFirstOrThrow());
    expect(sub).toEqual({ paused_until: null, paused_at: null });
  });
});

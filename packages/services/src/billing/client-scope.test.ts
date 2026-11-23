/**
 * Chaque client voit son périmètre (W2-05, W2-06, W2-08, W2-13, W2-15) : le contact d'un client
 * d'agence ne lit ni l'usage, ni la facturation, ni le nom d'un autre client.
 */
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NotFoundError } from '../errors.ts';
import { generationStatus } from '../planning/generation.ts';
import { getTemplateLibrary } from '../visuals/templates.ts';
import { aiPauseFor, allowanceForWorkspace, PAUSED_BY_AGENCY } from './allowance.ts';
import { type BillingEvent } from './stripe.ts';
import { applyBillingEvent, billingOverview, isManagedByAgency, paymentAlerts } from './subscriptions.ts';
import { connectionLimit, notifyConnectionLimit, profileConnectionLimit, trialBanners } from './trial.ts';
import { dueUsageAlerts } from './usage-alerts.ts';

let db: Database;
const NOW = new Date('2026-11-20T10:00:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
let eventNo = 0;

beforeAll(async () => {
  db = await openTestDatabase();
  await asSystem(db, (trx) => trx.updateTable('plans').set({ stripe_price_monthly: 'price_scope', price_monthly_cents: 1000 }).where('key', '=', 'agence').execute());
});
afterAll(() => closeTestDatabase(db));

const writePosts = (workspaceId: string, count: number) =>
  asSystem(db, (trx) =>
    trx
      .insertInto('ai_usage')
      .values(Array.from({ length: count }, () => ({ workspace_id: workspaceId, provider: 'p', model: 'm', purpose: 'write' as const, kind: 'text' as const, counted_in_quota: true, at: days(-1) })))
      .execute(),
  );

/** Une agence en essai, deux clients à 4 et 2 posts, un contact sur le premier. */
async function agency() {
  const org = await createOrganization(db, { kind: 'agence', workspaces: 2, name: 'Agence Lumen' });
  const [alpha, beta] = org.workspaceIds as [string, string];
  await asSystem(db, async (trx) => {
    await trx.updateTable('organizations').set({ trial_ends_at: days(10) }).where('id', '=', org.orgId).execute();
    await trx.updateTable('workspaces').set({ name: 'Alpha Conseil' }).where('id', '=', alpha).execute();
    await trx.updateTable('workspaces').set({ name: 'Beta Industrie' }).where('id', '=', beta).execute();
  });
  await writePosts(alpha, 4);
  await writePosts(beta, 2);
  const contact = await createUser(db, 'contact');
  await addMember(db, alpha, contact, 'admin');
  return { ...org, alpha, beta, contact };
}

const subscription = (orgId: string, overrides: Partial<Extract<BillingEvent, { kind: 'subscription' }>> = {}): BillingEvent => ({
  kind: 'subscription',
  eventId: `evt_scope_${(eventNo += 1)}`,
  orgId,
  customerId: `cus_${orgId}`,
  subscriptionId: `sub_${orgId}`,
  priceId: 'price_scope',
  quantity: 1,
  status: 'active',
  interval: 'month',
  periodStart: days(-5),
  periodEnd: days(25),
  cancelAtPeriodEnd: false,
  ...overrides,
});

describe('usage et facturation vus par un contact client (W2-06, W2-15)', () => {
  it('pendant l’essai : son chiffre seul, aucune donnée d’abonnement', async () => {
    const { alpha, contact } = await agency();
    const view = await billingOverview(db, contact, alpha, NOW);
    expect(view.managedByAgency).toBe(true);
    expect(view.usage.map((u) => u.workspaceName)).toEqual(['Alpha Conseil']);
    expect(view.usage[0]?.allowance.posts).toEqual({ used: 4, limit: null, remaining: null });
    expect(view).toMatchObject({ subscription: null, plans: [], packs: [], trialEndsAt: null, closureDueAt: null, sharedPosts: null });
    expect(JSON.stringify(view)).not.toContain('Beta Industrie');
  });

  it('après une résiliation : toujours son chiffre, et le motif de facturation ne passe pas', async () => {
    const { orgId, alpha, contact } = await agency();
    await applyBillingEvent(db, subscription(orgId), NOW);
    await applyBillingEvent(db, subscription(orgId, { status: 'canceled', periodEnd: days(-1) }), NOW);
    const view = await billingOverview(db, contact, alpha, NOW);
    expect(view.usage[0]?.allowance).toMatchObject({ mode: 'trial_over', workspacePosts: 4, posts: { used: 4 }, reason: PAUSED_BY_AGENCY });
    expect(view.subscription).toBeNull();
    expect(await aiPauseFor(db, contact, alpha, NOW)).toEqual({ message: PAUSED_BY_AGENCY, action: null, href: null });
  });

  it('le propriétaire lit le chiffre de chaque client et, à part, le total commun', async () => {
    const { alpha, beta, ownerId } = await agency();
    const view = await billingOverview(db, ownerId, alpha, NOW);
    expect(view.managedByAgency).toBe(false);
    expect(view.usage.find((u) => u.workspaceId === alpha)?.allowance.workspacePosts).toBe(4);
    expect(view.usage.find((u) => u.workspaceId === beta)?.allowance.workspacePosts).toBe(2);
    expect(view.sharedPosts).toEqual({ used: 6, limit: 10, remaining: 4 });
  });

  it('Rédaction : le contact ne déduit pas l’usage des autres du « reste »', async () => {
    const { alpha, contact, ownerId } = await agency();
    expect(await generationStatus(db, contact, alpha, NOW)).toMatchObject({ onTrial: false, sinceStart: true, month: { countedPosts: 4 }, quota: { used: 4, limit: null, remaining: null }, sharedQuota: false });
    expect(await generationStatus(db, ownerId, alpha, NOW)).toMatchObject({ month: { countedPosts: 4 }, quota: { used: 6, limit: 10, remaining: 4 }, sharedQuota: true });
  });

  it('alerte de quota : chez une agence, au propriétaire seul, jamais au contact du client', async () => {
    const { orgId, alpha, contact, ownerId } = await agency();
    await createAccount(db, alpha);
    await applyBillingEvent(db, subscription(orgId), NOW);
    const before = await asSystem(db, (trx) => allowanceForWorkspace(trx, alpha, NOW));
    await writePosts(alpha, Math.max(1, (before.posts.limit as number) - before.posts.used));
    const alert = (await dueUsageAlerts(db, NOW)).find((candidate) => candidate.workspaceId === alpha);
    expect(alert?.recipientIds).toContain(ownerId);
    expect(alert?.recipientIds).not.toContain(contact);
  });

  it('limite atteinte : le blocage dit l’état de l’espace, sans la facturation de l’agence', async () => {
    const { alpha, beta, contact } = await agency();
    await createAccount(db, alpha);
    await asSystem(db, (trx) => trx.insertInto('editorial_lines').values({ workspace_id: alpha, version: 1, rules: JSON.stringify({}) }).execute());
    await writePosts(beta, 4);
    const status = await generationStatus(db, contact, alpha, NOW);
    expect(status.blocker).toMatchObject({ code: 'redaction_quota', message: PAUSED_BY_AGENCY, href: `/planning/${alpha}` });
  });

  it('mention d’une fonction hors formule : seule la personne gérée par une agence reçoit la phrase neutre', async () => {
    const { alpha, contact, ownerId } = await agency();
    expect(await isManagedByAgency(db, contact, alpha)).toBe(true);
    expect(await isManagedByAgency(db, ownerId, alpha)).toBe(false);
    const company = await createOrganization(db, { kind: 'entreprise' });
    const ws = company.workspaceIds[0] as string;
    const member = await createUser(db, 'membre-entreprise');
    await addMember(db, ws, member, 'admin');
    expect(await isManagedByAgency(db, member, ws)).toBe(false);
    await expect(isManagedByAgency(db, member, alpha)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('le bandeau d’essai reste au propriétaire de l’agence', async () => {
    const { contact, ownerId, orgId } = await agency();
    expect((await trialBanners(db, contact, NOW)).filter((t) => t.orgId === orgId)).toEqual([]);
    expect((await trialBanners(db, ownerId, NOW)).filter((t) => t.orgId === orgId)).toHaveLength(1);
  });

  it('une entreprise garde sa lecture : un seul espace, le plafond reste affiché', async () => {
    const org = await createOrganization(db, { kind: 'entreprise' });
    const ws = org.workspaceIds[0] as string;
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: days(10) }).where('id', '=', org.orgId).execute());
    await writePosts(ws, 3);
    const admin = await createUser(db, 'admin');
    await addMember(db, ws, admin, 'admin');
    const view = await billingOverview(db, admin, ws, NOW);
    expect(view.managedByAgency).toBe(false);
    expect(view.usage[0]?.allowance.posts).toEqual({ used: 3, limit: 10, remaining: 7 });
    expect(view.plans.length).toBeGreaterThan(0);
  });
});

describe('un seul compteur d’images pour une même période', () => {
  it('abonné : Visuels et Abonnement comptent le même mois de quota', async () => {
    const org = await createOrganization(db, { kind: 'agence' });
    const ws = org.workspaceIds[0] as string;
    await createAccount(db, ws);
    await asSystem(db, (trx) =>
      trx
        .insertInto('ai_usage')
        .values([
          // Avant le début du mois de quota (15 novembre), mais dans le mois civil.
          { workspace_id: ws, provider: 'p', model: 'm', purpose: 'image', kind: 'image', units: 2, counted_in_quota: true, at: days(-10) },
          { workspace_id: ws, provider: 'p', model: 'm', purpose: 'image', kind: 'image', units: 3, counted_in_quota: true, at: days(-1) },
        ])
        .execute(),
    );
    await applyBillingEvent(db, subscription(org.orgId), NOW);
    const billing = (await billingOverview(db, org.ownerId, ws, NOW)).usage[0]?.allowance.images.used;
    const visuals = (await getTemplateLibrary(db, org.ownerId, ws, NOW)).imageBudget.used;
    expect(billing).toBe(3);
    expect(visuals).toBe(3);
  });
});

describe('fin d’impayé et de conservation (W2-08, W2-13)', () => {
  it('le paiement efface aussitôt la suppression programmée', async () => {
    const org = await createOrganization(db);
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: days(-20), erasure_due_at: days(70), erasure_reason: 'essai', erasure_notices: ['j30'] }).where('id', '=', org.orgId).execute());
    await asSystem(db, (trx) => trx.updateTable('plans').set({ stripe_price_monthly: 'price_scope_e', price_monthly_cents: 1000 }).where('key', '=', 'essentiel').execute());
    await applyBillingEvent(db, subscription(org.orgId, { priceId: 'price_scope_e' }), NOW);
    const row = await asSystem(db, (trx) => trx.selectFrom('organizations').select(['erasure_due_at', 'erasure_reason', 'erasure_notices']).where('id', '=', org.orgId).executeTakeFirstOrThrow());
    expect(row).toEqual({ erasure_due_at: null, erasure_reason: null, erasure_notices: [] });
  });

  it('une fermeture demandée n’est pas levée par ce chemin quand une fin est programmée', async () => {
    const org = await createOrganization(db);
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ status: 'closed', erasure_due_at: days(25), erasure_reason: 'demande' }).where('id', '=', org.orgId).execute());
    await applyBillingEvent(db, subscription(org.orgId, { priceId: 'price_scope_e', cancelAtPeriodEnd: true }), NOW);
    const row = await asSystem(db, (trx) => trx.selectFrom('organizations').select('erasure_reason').where('id', '=', org.orgId).executeTakeFirstOrThrow());
    expect(row.erasure_reason).toBe('demande');
  });

  it('le propriétaire est alerté dès l’échec, jusqu’à la suspension ; le contact jamais', async () => {
    const { orgId, ownerId, contact } = await agency();
    await applyBillingEvent(db, subscription(orgId), NOW);
    await applyBillingEvent(db, { kind: 'payment_failed', eventId: `evt_scope_${(eventNo += 1)}`, subscriptionId: `sub_${orgId}` } as BillingEvent, NOW);
    const [alert] = await paymentAlerts(db, ownerId, days(1));
    expect(alert).toMatchObject({ orgId, suspendsAt: days(14) });
    expect(await paymentAlerts(db, contact, days(1))).toEqual([]);
    expect(await paymentAlerts(db, ownerId, days(15))).toEqual([]);
  });
});

describe('limite de comptes de l’essai (W2-05)', () => {
  async function fullTrial(kind: 'entreprise' | 'agence' = 'entreprise') {
    const org = await createOrganization(db, { kind });
    const ws = org.workspaceIds[0] as string;
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: days(10) }).where('id', '=', org.orgId).execute());
    for (let i = 0; i < 3; i += 1) await createAccount(db, ws);
    const admin = await createUser(db, 'admin');
    await addMember(db, ws, admin, 'admin');
    const member = await createUser(db, 'collaborateur');
    await addMember(db, ws, member, 'contributor');
    return { ...org, ws, admin, member };
  }
  const notices = (userId: string) => asSystem(db, (trx) => trx.selectFrom('notifications').select(['channel', 'payload']).where('user_id', '=', userId).where('kind', '=', 'limite_comptes').execute());

  it('la limite se lit avant LinkedIn, et seul le propriétaire peut souscrire', async () => {
    const { ws, ownerId, member } = await fullTrial();
    expect(await connectionLimit(db, ownerId, ws, NOW)).toEqual({ code: 'essai_comptes', canSubscribe: true });
    expect(await profileConnectionLimit(db, member, ws, NOW)).toEqual({ code: 'essai_comptes', canSubscribe: false });
  });

  it('renouveler un profil déjà connecté reste possible', async () => {
    const { ws, member } = await fullTrial();
    await createAccount(db, ws, { holder_user_id: member, status: 'expired' });
    expect(await profileConnectionLimit(db, member, ws, NOW)).toBeNull();
  });

  it('propriétaire et administrateurs sont prévenus une fois par jour, par e-mail et dans l’application', async () => {
    const { ws, ownerId, admin, member } = await fullTrial();
    expect(await notifyConnectionLimit(db, member, ws, NOW)).toBe(true);
    expect(await notifyConnectionLimit(db, member, ws, new Date(NOW.getTime() + 3_600_000))).toBe(true);
    expect((await notices(ownerId)).map((n) => n.channel).sort()).toEqual(['email', 'in_app']);
    expect(await notices(admin)).toHaveLength(2);
    expect(await notices(member)).toEqual([]);
    await notifyConnectionLimit(db, member, ws, days(2));
    expect(await notices(ownerId)).toHaveLength(4);
  });

  it('agence : seul le propriétaire est prévenu, pas le contact administrateur du client', async () => {
    const { ws, ownerId, admin, member } = await fullTrial('agence');
    await notifyConnectionLimit(db, member, ws, NOW);
    expect(await notices(ownerId)).toHaveLength(2);
    expect(await notices(admin)).toEqual([]);
  });
});

describe('compteur de décision inchangé', () => {
  it('l’essai reste plafonné pour toute l’organisation', async () => {
    const { alpha, beta } = await agency();
    await writePosts(beta, 4);
    const allowance = await asSystem(db, (trx) => allowanceForWorkspace(trx, alpha, NOW));
    expect(allowance.posts).toEqual({ used: 10, limit: 10, remaining: 0 });
    expect(allowance.workspacePosts).toBe(4);
    // Rapports et suivi des demandes sont lus par le client : rien de l'essai de l'agence.
    expect(allowance.memberReason).toBe(PAUSED_BY_AGENCY);
  });

  it('une entreprise garde le motif exact dans ses rapports', async () => {
    const org = await createOrganization(db, { kind: 'entreprise' });
    const ws = org.workspaceIds[0] as string;
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: days(-1) }).where('id', '=', org.orgId).execute());
    expect((await asSystem(db, (trx) => allowanceForWorkspace(trx, ws, NOW))).memberReason).toMatch(/Essai gratuit terminé/);
  });
});

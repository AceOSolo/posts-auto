import { randomUUID } from 'node:crypto';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dueMfaReminders, MFA_ENFORCEMENT_START, MFA_GRACE_DAYS } from '../auth/totp.ts';
import { type BillingEvent, FakeBilling, type ProviderSubscription, parseStripeEvent } from '../billing/stripe.ts';
import { applyBillingEvent, startSubscription } from '../billing/subscriptions.ts';
import { notificationMail } from '../mail/templates.ts';
import { ORG_CLOSURE_GRACE_DAYS, RETENTION_DAYS, requestAccountDeletion, requestOrgClosure, runErasureTick } from './erasure.ts';

vi.setConfig({ testTimeout: 60_000 });

let db: Database;
let platformAdmin: string;
const NOW = new Date('2026-11-23T10:00:00Z');
const DAY = 86_400_000;
const days = (n: number) => new Date(NOW.getTime() + n * DAY);
const PRICE = 'price_fermeture_m';

type SubscriptionEvent = Extract<BillingEvent, { kind: 'subscription' }>;
const subEvent = (orgId: string, over: Partial<SubscriptionEvent> = {}): SubscriptionEvent => ({
  kind: 'subscription',
  eventId: `evt_${randomUUID()}`,
  orgId,
  customerId: `cus_${orgId}`,
  subscriptionId: `sub_${orgId}`,
  priceId: PRICE,
  quantity: 1,
  status: 'active',
  interval: 'month',
  periodStart: days(-5),
  periodEnd: days(25),
  cancelAtPeriodEnd: false,
  ...over,
});

const orgRow = (id: string) => asSystem(db, (trx) => trx.selectFrom('organizations').select(['status', 'erasure_due_at', 'erasure_reason', 'erasure_notices', 'payment_pending_until']).where('id', '=', id).executeTakeFirst());
const notifications = (kind: string, userId?: string) =>
  asSystem(db, (trx) =>
    trx
      .selectFrom('notifications')
      .select(['payload', 'user_id'])
      .where('kind', '=', kind)
      .where('channel', '=', 'email')
      .$if(userId !== undefined, (q) => q.where('user_id', '=', userId as string))
      .execute(),
  );
const alertsFor = async (orgId: string) => (await notifications('purge_reportee', platformAdmin)).filter((n) => (n.payload as { orgId?: string }).orgId === orgId);
const orphanAlerts = async (ref: string) => (await notifications('paiement_orphelin', platformAdmin)).filter((n) => JSON.stringify(n.payload).includes(ref));

async function closingOrg(name: string) {
  const org = await createOrganization(db, { name });
  const ws = org.workspaceIds[0] as string;
  await asSystem(db, (trx) => trx.updateTable('organizations').set({ stripe_customer_id: `cus_${org.orgId}` }).where('id', '=', org.orgId).execute());
  return { ...org, ws };
}

/** Abonnement résilié à l'échéance, puis fermeture demandée. */
async function closingSubscriber(name: string, periodEnd = days(25)) {
  const org = await closingOrg(name);
  await applyBillingEvent(db, subEvent(org.orgId, { cancelAtPeriodEnd: true, periodEnd }), NOW);
  await requestOrgClosure(db, org.ownerId, org.ws, name, NOW);
  return org;
}

/** Passages quotidiens jusqu'au jour dit ; renvoie les organisations purgées. */
async function tickDaily(from: number, to: number, provider: FakeBilling | null = null) {
  const purged: string[] = [];
  for (let day = from; day <= to; day += 1) purged.push(...(await runErasureTick(db, days(day), provider)).purgedOrganizations);
  return purged;
}

/** Amène une fermeture demandée jusqu'à la veille de sa date : tous les préavis sont partis. */
const untilLastNotice = (provider: FakeBilling | null = null) => tickDaily(1, ORG_CLOSURE_GRACE_DAYS - 1, provider);

beforeAll(async () => {
  db = await openTestDatabase();
  platformAdmin = await createUser(db, 'editeur-alertes');
  await asSystem(db, async (trx) => {
    await trx.insertInto('platform_admins').values({ user_id: platformAdmin }).execute();
    await trx.updateTable('plans').set({ stripe_price_monthly: PRICE }).where('key', '=', 'essentiel').execute();
  });
});
afterAll(() => closeTestDatabase(db));

describe('un abonnement qui continue annule la fermeture', () => {
  it('reprise au portail après une fermeture demandée : rouverte, prévenue, jamais purgée', async () => {
    const org = await closingSubscriber('Reprise Portail');
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'closed', erasure_reason: 'demande' });
    await applyBillingEvent(db, subEvent(org.orgId, { cancelAtPeriodEnd: false }), days(2));
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'active', erasure_due_at: null, erasure_reason: null, erasure_notices: [] });
    expect(await notifications('fermeture_levee', org.ownerId)).toHaveLength(1);
    expect(await tickDaily(3, ORG_CLOSURE_GRACE_DAYS + 3)).not.toContain(org.orgId);
    expect(await orgRow(org.orgId)).toBeDefined();
  });

  it('souscription pendant la fermeture d’un essai : rouverte, service relancé', async () => {
    const org = await closingOrg('Essai Paye');
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: days(5) }).where('id', '=', org.orgId).execute());
    await requestOrgClosure(db, org.ownerId, org.ws, 'Essai Paye', NOW);
    await applyBillingEvent(db, subEvent(org.orgId), days(3));
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'active', erasure_reason: null });
    expect(await tickDaily(4, ORG_CLOSURE_GRACE_DAYS + 2)).not.toContain(org.orgId);
  });

  it('paiement de la facture reçu seul : la fermeture tombe aussi', async () => {
    const org = await closingSubscriber('Facture Payee');
    // La résiliation a été annulée chez Stripe, l'événement d'abonnement n'est pas encore là.
    await asSystem(db, (trx) => trx.updateTable('subscriptions').set({ cancel_at_period_end: false }).where('org_id', '=', org.orgId).execute());
    await applyBillingEvent(db, { kind: 'payment_succeeded', eventId: `evt_${randomUUID()}`, subscriptionId: `sub_${org.orgId}` }, days(2));
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'active', erasure_reason: null });
  });

  it('impayé d’un abonnement repris : la fermeture tombe, l’organisation reste en impayé', async () => {
    const org = await closingSubscriber('Reprise Impayee');
    await applyBillingEvent(db, subEvent(org.orgId, { status: 'past_due', cancelAtPeriodEnd: false }), days(2));
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'past_due', erasure_reason: null });
  });

  it('un paiement sur un abonnement qui s’arrête à l’échéance ne lève pas la fermeture', async () => {
    const org = await closingSubscriber('Fin Programmee');
    await applyBillingEvent(db, { kind: 'payment_succeeded', eventId: `evt_${randomUUID()}`, subscriptionId: `sub_${org.orgId}` }, days(2));
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'closed', erasure_reason: 'demande' });
  });

  it('un ancien événement reçu en retard ne relance pas une organisation en fermeture', async () => {
    const org = await closingOrg('Evenement Ancien');
    await applyBillingEvent(db, subEvent(org.orgId, { cancelAtPeriodEnd: true, occurredAt: days(-1) }), NOW);
    await requestOrgClosure(db, org.ownerId, org.ws, 'Evenement Ancien', NOW);
    // L'état d'avant la résiliation arrive après : il ne doit rien changer.
    await applyBillingEvent(db, subEvent(org.orgId, { cancelAtPeriodEnd: false, occurredAt: days(-2) }), days(1));
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'closed', erasure_reason: 'demande' });
    const sub = await asSystem(db, (trx) => trx.selectFrom('subscriptions').select('cancel_at_period_end').where('org_id', '=', org.orgId).executeTakeFirstOrThrow());
    expect(sub.cancel_at_period_end).toBe(true);
  });

  it('abonnement redevenu actif sans que la fermeture soit levée : la passe de purge la lève', async () => {
    const org = await closingSubscriber('Rattrapage');
    await untilLastNotice();
    await asSystem(db, (trx) => trx.updateTable('subscriptions').set({ cancel_at_period_end: false }).where('org_id', '=', org.orgId).execute());
    const report = await runErasureTick(db, days(ORG_CLOSURE_GRACE_DAYS + 2));
    expect(report.purgedOrganizations).not.toContain(org.orgId);
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'active', erasure_reason: null });
    expect(await notifications('fermeture_levee', org.ownerId)).toHaveLength(1);
  });

  it('la date retient une période déjà payée, puis la suppression passe à la fin de l’abonnement', async () => {
    const org = await closingSubscriber('Periode Payee', days(45));
    const row = await orgRow(org.orgId);
    expect(row?.erasure_due_at).toEqual(days(45));
    const provider = new FakeBilling('http://localhost');
    expect(await tickDaily(1, 44, provider)).not.toContain(org.orgId);
    await applyBillingEvent(db, subEvent(org.orgId, { status: 'canceled', cancelAtPeriodEnd: true, periodEnd: days(45) }), days(45));
    expect(await tickDaily(45, 47, provider)).toContain(org.orgId);
  });

  it('une résiliation à l’échéance repoussée après la demande décale la date et refait les préavis', async () => {
    const org = await closingOrg('Decalage');
    await requestOrgClosure(db, org.ownerId, org.ws, 'Decalage', NOW);
    await applyBillingEvent(db, subEvent(org.orgId, { cancelAtPeriodEnd: true, periodEnd: days(60) }), days(1));
    await runErasureTick(db, days(2));
    expect(await orgRow(org.orgId)).toMatchObject({ erasure_reason: 'demande', erasure_due_at: days(60) });
    expect((await tickDaily(3, 59)).includes(org.orgId)).toBe(false);
    const steps = (await notifications('suppression_programmee', org.ownerId)).map((n) => (n.payload as { dueAt: string }).dueAt);
    expect(steps.filter((d) => d === days(60).toISOString()).length).toBeGreaterThanOrEqual(2);
  });

  it('un propriétaire dont l’abonnement continue ne peut pas supprimer son compte', async () => {
    const org = await closingSubscriber('Compte Proprio');
    await asSystem(db, (trx) => trx.updateTable('subscriptions').set({ cancel_at_period_end: false }).where('org_id', '=', org.orgId).execute());
    const email = (await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', org.ownerId).executeTakeFirstOrThrow())).email;
    await expect(requestAccountDeletion(db, org.ownerId, email, days(1))).rejects.toMatchObject({ code: 'proprietaire_a_remplacer' });
  });
});

describe('paiement en cours', () => {
  it('une session de paiement ouverte retient la purge, puis le délai passe', async () => {
    const org = await closingOrg('Caisse Ouverte');
    await requestOrgClosure(db, org.ownerId, org.ws, 'Caisse Ouverte', NOW);
    await untilLastNotice();
    const dueDay = ORG_CLOSURE_GRACE_DAYS + 1;
    const provider = new FakeBilling('http://localhost');
    await asSystem(db, (trx) => trx.updateTable('plans').set({ price_monthly_cents: 4900 }).where('key', '=', 'essentiel').execute());
    await startSubscription(db, provider, org.ownerId, org.ws, { planKey: 'essentiel', interval: 'month' }, { success: 'http://x/ok', cancel: 'http://x/non' }, days(dueDay));
    expect((await orgRow(org.orgId))?.payment_pending_until).toEqual(new Date(days(dueDay).getTime() + 48 * 3_600_000));
    expect((await runErasureTick(db, days(dueDay + 1), provider)).purgedOrganizations).not.toContain(org.orgId);
    // Paiement abandonné : 48 heures plus tard, la suppression demandée reprend son cours.
    expect((await runErasureTick(db, days(dueDay + 3), provider)).purgedOrganizations).toContain(org.orgId);
  });

  it('un événement « incomplete » retient la purge d’une fermeture due', async () => {
    const org = await closingOrg('Paiement Incomplet');
    await requestOrgClosure(db, org.ownerId, org.ws, 'Paiement Incomplet', NOW);
    await untilLastNotice();
    await applyBillingEvent(db, subEvent(org.orgId, { status: 'incomplete' }), days(ORG_CLOSURE_GRACE_DAYS));
    const provider = new FakeBilling('http://localhost');
    expect((await runErasureTick(db, days(ORG_CLOSURE_GRACE_DAYS + 1), provider)).purgedOrganizations).not.toContain(org.orgId);
    await applyBillingEvent(db, subEvent(org.orgId, { status: 'active' }), days(ORG_CLOSURE_GRACE_DAYS + 1));
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'active', erasure_reason: null, payment_pending_until: null });
  });
});

describe('V2-02 : une tentative inaboutie n’avance jamais la suppression', () => {
  it('résilié il y a 10 jours, essai fini il y a 70 jours, puis « incomplete » : toujours 90 jours après la fin', async () => {
    const org = await closingOrg('Retour Inabouti');
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: days(-70) }).where('id', '=', org.orgId).execute());
    await applyBillingEvent(db, subEvent(org.orgId, { status: 'canceled', periodStart: days(-40), periodEnd: days(-10) }), days(-10));
    await runErasureTick(db, NOW);
    expect(await orgRow(org.orgId)).toMatchObject({ erasure_reason: 'resiliation', erasure_due_at: days(RETENTION_DAYS - 10) });

    await applyBillingEvent(db, subEvent(org.orgId, { subscriptionId: `sub_nouveau_${org.orgId}`, status: 'incomplete', periodStart: days(0.5), periodEnd: days(30) }), days(0.5));
    await runErasureTick(db, days(1));
    expect(await orgRow(org.orgId)).toMatchObject({ erasure_reason: 'resiliation', erasure_due_at: days(RETENTION_DAYS - 10) });
    const sub = await asSystem(db, (trx) => trx.selectFrom('subscriptions').select(['status', 'stripe_subscription_id']).where('org_id', '=', org.orgId).executeTakeFirstOrThrow());
    expect(sub).toEqual({ status: 'canceled', stripe_subscription_id: `sub_${org.orgId}` });
  });

  it('le nouvel abonnement payé remplace bien l’ancien', async () => {
    const org = await closingOrg('Retour Abouti');
    await applyBillingEvent(db, subEvent(org.orgId, { status: 'canceled', periodStart: days(-40), periodEnd: days(-10) }), days(-10));
    const next = `sub_retour_${org.orgId}`;
    await applyBillingEvent(db, subEvent(org.orgId, { subscriptionId: next, status: 'incomplete', periodStart: NOW, periodEnd: days(30) }), NOW);
    await applyBillingEvent(db, subEvent(org.orgId, { subscriptionId: next, status: 'active', periodStart: NOW, periodEnd: days(30) }), NOW);
    expect(await asSystem(db, (trx) => trx.selectFrom('subscriptions').select(['status', 'stripe_subscription_id']).where('org_id', '=', org.orgId).executeTakeFirstOrThrow())).toEqual({ status: 'active', stripe_subscription_id: next });
  });

  it('un motif qui change ne rapproche pas une date déjà annoncée', async () => {
    const org = await closingOrg('Motif Change');
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: days(-70), erasure_due_at: days(80), erasure_reason: 'resiliation', erasure_notices: [] }).where('id', '=', org.orgId).execute());
    await runErasureTick(db, NOW);
    expect(await orgRow(org.orgId)).toMatchObject({ erasure_reason: 'essai', erasure_due_at: days(80) });
  });
});

describe('V2-03 : l’abonnement est annulé avant toute suppression', () => {
  const open = (id: string, over: Partial<ProviderSubscription> = {}): ProviderSubscription => ({ id, status: 'unpaid', cancelAtPeriodEnd: false, currentPeriodEnd: days(10), ...over });

  it('impayé à l’échéance : annulé chez le fournisseur alors que l’organisation existe encore, puis purgé', async () => {
    const org = await closingOrg('Impaye Purge');
    await applyBillingEvent(db, subEvent(org.orgId, { status: 'unpaid' }), days(-120));
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ status: 'suspended' }).where('id', '=', org.orgId).execute());
    const provider = new FakeBilling('http://localhost');
    provider.open.set(`cus_${org.orgId}`, [open(`sub_${org.orgId}`)]);
    const seen: boolean[] = [];
    const cancel = provider.cancelSubscription.bind(provider);
    provider.cancelSubscription = async (id) => {
      seen.push((await db.selectFrom('organizations').select('id').where('id', '=', org.orgId).executeTakeFirst()) !== undefined);
      await cancel(id);
    };
    const purged = await tickDaily(0, 32, provider);
    expect(purged).toContain(org.orgId);
    expect(provider.canceled).toEqual([`sub_${org.orgId}`]);
    expect(seen).toEqual([true]);
    expect(await orgRow(org.orgId)).toBeUndefined();
  });

  it('annulation en échec : rien n’est supprimé, l’éditeur est alerté une fois par jour, la passe suivante réessaie', async () => {
    const org = await closingSubscriber('Annulation Echec', days(5));
    await applyBillingEvent(db, subEvent(org.orgId, { status: 'canceled', cancelAtPeriodEnd: true, periodEnd: days(5) }), days(5));
    const provider = new FakeBilling('http://localhost');
    provider.open.set(`cus_${org.orgId}`, [open(`sub_ancien_${org.orgId}`, { status: 'past_due', cancelAtPeriodEnd: true, currentPeriodEnd: days(6) })]);
    const cancel = provider.cancelSubscription.bind(provider);
    let down = true;
    provider.cancelSubscription = async (id) => {
      if (down) throw new Error('Stripe injoignable');
      await cancel(id);
    };
    await untilLastNotice(provider);
    const at = days(ORG_CLOSURE_GRACE_DAYS + 1);
    const first = await runErasureTick(db, at, provider);
    expect(first.purgedOrganizations).not.toContain(org.orgId);
    expect(first.failed).toContain(org.orgId);
    expect(await orgRow(org.orgId)).toBeDefined();
    expect(await alertsFor(org.orgId)).toHaveLength(1);
    await runErasureTick(db, new Date(at.getTime() + 3_600_000), provider);
    expect(await alertsFor(org.orgId)).toHaveLength(1);
    await runErasureTick(db, new Date(at.getTime() + DAY + 3_600_000), provider);
    expect(await alertsFor(org.orgId)).toHaveLength(2);

    down = false;
    expect((await runErasureTick(db, new Date(at.getTime() + 2 * DAY), provider)).purgedOrganizations).toContain(org.orgId);
    expect(provider.canceled).toContain(`sub_ancien_${org.orgId}`);
  });

  it('fournisseur non configuré : une organisation avec un client Stripe n’est pas purgée', async () => {
    const org = await closingOrg('Sans Fournisseur');
    await requestOrgClosure(db, org.ownerId, org.ws, 'Sans Fournisseur', NOW);
    await untilLastNotice();
    const report = await runErasureTick(db, days(ORG_CLOSURE_GRACE_DAYS + 1), null);
    expect(report.purgedOrganizations).not.toContain(org.orgId);
    expect(report.failed).toContain(org.orgId);
    expect(await alertsFor(org.orgId)).toHaveLength(1);
  });

  it('le fournisseur dit que l’abonnement court (événement perdu) : pas de purge, fermeture levée, éditeur alerté', async () => {
    const org = await closingOrg('Evenement Perdu');
    await requestOrgClosure(db, org.ownerId, org.ws, 'Evenement Perdu', NOW);
    const provider = new FakeBilling('http://localhost');
    await untilLastNotice(provider);
    provider.open.set(`cus_${org.orgId}`, [open(`sub_perdu_${org.orgId}`, { status: 'active' })]);
    const report = await runErasureTick(db, days(ORG_CLOSURE_GRACE_DAYS + 1), provider);
    expect(report.purgedOrganizations).not.toContain(org.orgId);
    expect(provider.canceled).toEqual([]);
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'active', erasure_reason: null });
    expect(await alertsFor(org.orgId)).toHaveLength(1);
  });

  it('paiement en cours chez le fournisseur : la purge attend sans alerte', async () => {
    const org = await closingOrg('Incomplet Fournisseur');
    await requestOrgClosure(db, org.ownerId, org.ws, 'Incomplet Fournisseur', NOW);
    const provider = new FakeBilling('http://localhost');
    await untilLastNotice(provider);
    provider.open.set(`cus_${org.orgId}`, [open(`sub_x_${org.orgId}`, { status: 'incomplete' })]);
    const report = await runErasureTick(db, days(ORG_CLOSURE_GRACE_DAYS + 1), provider);
    expect(report.purgedOrganizations).not.toContain(org.orgId);
    expect(report.failed).not.toContain(org.orgId);
    expect(provider.canceled).toEqual([]);
    expect(await alertsFor(org.orgId)).toHaveLength(0);
  });

  it('un paiement reçu pour une organisation disparue alerte l’éditeur', async () => {
    const org = await closingOrg('Disparue');
    await requestOrgClosure(db, org.ownerId, org.ws, 'Disparue', NOW);
    const provider = new FakeBilling('http://localhost');
    await untilLastNotice(provider);
    expect((await runErasureTick(db, days(ORG_CLOSURE_GRACE_DAYS + 1), provider)).purgedOrganizations).toContain(org.orgId);

    await applyBillingEvent(db, { kind: 'payment_succeeded', eventId: `evt_${randomUUID()}`, subscriptionId: `sub_${org.orgId}`, customerId: `cus_${org.orgId}` }, days(40));
    expect(await orphanAlerts(`sub_${org.orgId}`)).toHaveLength(1);
    await applyBillingEvent(db, subEvent(org.orgId, { subscriptionId: `sub_actif_${org.orgId}` }), days(40));
    expect(await orphanAlerts(`sub_actif_${org.orgId}`)).toHaveLength(1);
    await applyBillingEvent(db, subEvent(org.orgId, { subscriptionId: `sub_fin_${org.orgId}`, status: 'canceled' }), days(40));
    expect(await orphanAlerts(`sub_fin_${org.orgId}`)).toHaveLength(0);
  });

  it('un paiement d’abonnement encore inconnu d’un client connu n’alerte pas (événements dans le désordre)', async () => {
    const org = await closingOrg('Client Connu');
    const ref = `sub_a_venir_${org.orgId}`;
    await applyBillingEvent(db, { kind: 'payment_succeeded', eventId: `evt_${randomUUID()}`, subscriptionId: ref, customerId: `cus_${org.orgId}` }, NOW);
    expect(await orphanAlerts(ref)).toHaveLength(0);
  });

  it('lit le client d’une facture Stripe', () => {
    const event = parseStripeEvent({ id: 'evt_x', type: 'invoice.paid', created: 1_800_000_000, data: { object: { customer: 'cus_42', parent: { subscription_details: { subscription: 'sub_42' } } } } });
    expect(event).toEqual({ kind: 'payment_succeeded', eventId: 'evt_x', subscriptionId: 'sub_42', customerId: 'cus_42' });
  });
});

describe('webhook reçu pendant la passe de purge', () => {
  const settled = async (promise: Promise<unknown>, ms: number) => Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

  it('le fournisseur voit l’abonnement repris : le webhook attend le verrou, puis l’organisation reste', async () => {
    const org = await closingOrg('Webhook Pendant');
    await requestOrgClosure(db, org.ownerId, org.ws, 'Webhook Pendant', NOW);
    const provider = new FakeBilling('http://localhost');
    await untilLastNotice(provider);
    const at = days(ORG_CLOSURE_GRACE_DAYS + 1);
    let webhook: Promise<boolean> | null = null;
    let waited = false;
    provider.openSubscriptions = async () => {
      webhook = applyBillingEvent(db, subEvent(org.orgId), at);
      // Tant que la passe tient le verrou, l'événement ne peut pas s'appliquer.
      waited = !(await settled(webhook, 300));
      return [{ id: `sub_${org.orgId}`, status: 'active', cancelAtPeriodEnd: false, currentPeriodEnd: days(60) }];
    };
    const report = await runErasureTick(db, at, provider);
    await webhook;
    expect(waited).toBe(true);
    expect(report.purgedOrganizations).not.toContain(org.orgId);
    expect(provider.canceled).toEqual([]);
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'active', erasure_reason: null });
    const sub = await asSystem(db, (trx) => trx.selectFrom('subscriptions').select('status').where('org_id', '=', org.orgId).executeTakeFirstOrThrow());
    expect(sub.status).toBe('active');
  });

  it('webhook arrivé après la décision de purger : il attend, puis l’éditeur est alerté', async () => {
    const org = await closingOrg('Webhook Tardif');
    await requestOrgClosure(db, org.ownerId, org.ws, 'Webhook Tardif', NOW);
    const provider = new FakeBilling('http://localhost');
    await untilLastNotice(provider);
    const at = days(ORG_CLOSURE_GRACE_DAYS + 1);
    let webhook: Promise<boolean> | null = null;
    provider.openSubscriptions = async () => {
      webhook = applyBillingEvent(db, subEvent(org.orgId, { subscriptionId: `sub_tardif_${org.orgId}` }), at);
      await settled(webhook, 300);
      return [];
    };
    const report = await runErasureTick(db, at, provider);
    await webhook;
    expect(report.purgedOrganizations).toContain(org.orgId);
    expect(await orgRow(org.orgId)).toBeUndefined();
    expect(await orphanAlerts(`sub_tardif_${org.orgId}`)).toHaveLength(1);
  });

  it('webhook juste avant la passe : la fermeture est levée, la passe n’y touche plus', async () => {
    const org = await closingOrg('Webhook Avant');
    await requestOrgClosure(db, org.ownerId, org.ws, 'Webhook Avant', NOW);
    const provider = new FakeBilling('http://localhost');
    await untilLastNotice(provider);
    const at = days(ORG_CLOSURE_GRACE_DAYS + 1);
    await applyBillingEvent(db, subEvent(org.orgId), at);
    expect((await runErasureTick(db, at, provider)).purgedOrganizations).not.toContain(org.orgId);
    expect(provider.canceled).toEqual([]);
  });
});

describe('V2-05 et messages', () => {
  const ctx = { appUrl: 'https://rostra.test', recipientName: null };
  const base = { name: 'Durand', reason: 'demande', dueAt: '2027-02-21T10:00:00.000Z', step: 'j7', workspaceId: 'ws-1' };

  it('accorde le participe avec le sujet', () => {
    expect(notificationMail('suppression_programmee', { ...base, scope: 'organisation' }, ctx)?.text).toContain('Les données de « Durand » seront définitivement supprimées');
    expect(notificationMail('suppression_programmee', { ...base, scope: 'compte' }, ctx)?.text).toContain('seront définitivement supprimés');
    expect(notificationMail('suppression_programmee', { ...base, scope: 'espace' }, ctx)?.text).toContain('seront définitivement supprimés');
  });

  it('prévient de la levée d’une fermeture et alerte l’éditeur en clair', () => {
    expect(notificationMail('fermeture_levee', { name: 'Durand', workspaceId: 'ws-1' }, ctx)?.text).toContain('https://rostra.test/abonnement/ws-1');
    expect(notificationMail('paiement_orphelin', { cause: 'paiement', subscriptionId: 'sub_1', customerId: 'cus_1' }, ctx)?.text).toContain('sub_1');
    expect(notificationMail('purge_reportee', { orgName: 'Durand', cause: 'annulation_impossible' }, ctx)?.subject).toContain('Durand');
  });
});

describe('V3-02 : rappels avant l’échéance de la double authentification', () => {
  const stepsOf = async (userId: string) => (await notifications('mfa_rappel', userId)).map((n) => (n.payload as { step: string }).step);

  it('3 jours avant, la veille, puis à l’échéance ; une seule fois chacun ; le contributeur n’est pas concerné', async () => {
    const org = await createOrganization(db, { name: 'Rappels MFA' });
    const contributor = await createUser(db, 'contributeur-mfa');
    await addMember(db, org.workspaceIds[0] as string, contributor, 'contributor');
    const created = new Date(MFA_ENFORCEMENT_START.getTime() + 10 * DAY);
    await asSystem(db, (trx) => trx.updateTable('users').set({ created_at: created }).where('id', 'in', [org.ownerId, contributor]).execute());
    const deadline = created.getTime() + MFA_GRACE_DAYS * DAY;
    const at = (daysBefore: number) => new Date(deadline - daysBefore * DAY);

    await dueMfaReminders(db, at(3.5));
    expect(await stepsOf(org.ownerId)).toEqual([]);
    await dueMfaReminders(db, at(2.9));
    await dueMfaReminders(db, at(2.8));
    expect(await stepsOf(org.ownerId)).toEqual(['j3']);
    await dueMfaReminders(db, at(0.9));
    expect(await stepsOf(org.ownerId)).toEqual(['j3', 'j1']);
    await dueMfaReminders(db, at(-0.1));
    await dueMfaReminders(db, at(-1));
    expect(await stepsOf(org.ownerId)).toEqual(['j3', 'j1', 'fin']);
    expect(await stepsOf(contributor)).toEqual([]);
  });

  it('tâche arrêtée longtemps : un seul rappel, le plus avancé', async () => {
    const org = await createOrganization(db, { name: 'Rappel Unique' });
    const created = new Date(MFA_ENFORCEMENT_START.getTime() + 20 * DAY);
    await asSystem(db, (trx) => trx.updateTable('users').set({ created_at: created }).where('id', '=', org.ownerId).execute());
    await dueMfaReminders(db, new Date(created.getTime() + (MFA_GRACE_DAYS + 2) * DAY));
    expect(await stepsOf(org.ownerId)).toEqual(['fin']);
  });

  it('double authentification déjà active : aucun rappel', async () => {
    const org = await createOrganization(db, { name: 'MFA Active' });
    const created = new Date(MFA_ENFORCEMENT_START.getTime() + 30 * DAY);
    await asSystem(db, async (trx) => {
      await trx.updateTable('users').set({ created_at: created }).where('id', '=', org.ownerId).execute();
      await trx.insertInto('user_totp').values({ user_id: org.ownerId, secret_encrypted: Buffer.from('x'), created_at: created, confirmed_at: created }).execute();
    });
    await dueMfaReminders(db, new Date(created.getTime() + (MFA_GRACE_DAYS + 1) * DAY));
    expect(await stepsOf(org.ownerId)).toEqual([]);
  });

  it('l’e-mail dit ce qui reste accessible', () => {
    const mail = notificationMail('mfa_rappel', { step: 'j3', deadline: '2026-11-27T00:00:00.000Z' }, { appUrl: 'https://rostra.test', recipientName: null });
    expect(mail?.text).toContain('https://rostra.test/securite');
    expect(mail?.text).toContain('abonnement, vos paiements et l’export');
  });
});

/**
 * Abonnement de l'organisation (FAC-01 à FAC-07).
 *
 * - Le propriétaire de l'organisation souscrit, change de formule ou résilie (portail Stripe).
 * - L'abonnement est le reflet de Stripe : il n'est écrit qu'à partir des événements reçus
 *   (applyBillingEvent), chacun traité une seule fois.
 * - Quantité facturée = comptes actifs de l'organisation (FAC-02), resynchronisée chaque
 *   jour : un ajout est facturé au prorata, un retrait compte à la période suivante.
 * - Impayé (FAC-06) : relances à J+3 et J+7, suspension à J+14 (billing/allowance.ts).
 */
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { sql } from 'kysely';
import { workspaceRole } from '../access.ts';
import { audit } from '../audit.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { alertEditor, liftOrgClosure, paymentPendingUntil, subscriptionContinues } from '../rgpd/closure.ts';
import { loadLegalIdentity } from '../site/legal.ts';
import { type Allowance, BILLABLE_ACCOUNT_STATUSES, PAUSED_BY_AGENCY, type Quota, UNPAID_SUSPENSION_DAYS, allowanceForWorkspace, isUnpaidSuspended, quotaWindow } from './allowance.ts';
import type { BillingEvent, BillingProvider } from './stripe.ts';

export interface PlanOffer {
  readonly key: string;
  readonly name: string;
  readonly postsPerAccount: number;
  readonly imagesPerAccount: number | null;
  readonly maxWorkspaces: number | null;
  readonly features: readonly string[];
  readonly monthly: boolean;
  readonly yearly: boolean;
  /** Prix affichés, en centimes hors taxes par compte ; null : pas encore fixé. */
  readonly priceMonthlyCents: number | null;
  readonly priceYearlyCents: number | null;
}

export interface WorkspaceUsage {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly accounts: number;
  readonly allowance: Allowance;
  /** Images possibles ce mois-ci : budget de l'espace (VIS-05) plus les packs achetés. */
  readonly imageBudget: number;
}

export interface BillingOverview {
  readonly orgId: string;
  readonly orgName: string;
  readonly orgKind: 'entreprise' | 'agence';
  /** Seul le propriétaire gère l'abonnement. */
  readonly canManage: boolean;
  readonly trialEndsAt: Date | null;
  /** Fermeture demandée en cours : souscrire l'annule. */
  readonly closureDueAt: Date | null;
  readonly subscription: {
    readonly planKey: string;
    readonly planName: string;
    readonly status: string;
    readonly interval: 'month' | 'year';
    readonly quantity: number;
    readonly periodEnd: Date;
    readonly cancelAtPeriodEnd: boolean;
    readonly overagePolicy: 'suspend' | 'packs';
    readonly pastDueSince: Date | null;
    /** M13 : en pause jusqu'à cette date (null : pas de pause en cours). */
    readonly pausedUntil: Date | null;
  } | null;
  readonly plans: readonly PlanOffer[];
  readonly packs: readonly { readonly key: string; readonly name: string; readonly available: boolean; readonly priceCents: number | null }[];
  readonly usage: readonly WorkspaceUsage[];
  readonly billableAccounts: number;
  /**
   * Contact d'un client d'agence : l'abonnement est celui de l'agence. Il ne reçoit ni formule,
   * ni échéance, ni prix, et seulement le chiffre de son espace (W2-06, W2-15).
   */
  readonly managedByAgency: boolean;
  /** Plafond partagé par tous les espaces pendant l'essai, pour le propriétaire ; null sinon. */
  readonly sharedPosts: Quota | null;
}

/** Ce que voit une personne qui n'est pas propriétaire : le chiffre de son espace, sans le plafond commun. */
function ownFigures(allowance: Allowance, managedByAgency: boolean): Allowance {
  return {
    ...allowance,
    posts: { used: allowance.workspacePosts, limit: null, remaining: null },
    ...(managedByAgency && {
      reason: allowance.reason === null ? null : PAUSED_BY_AGENCY,
      limitReason: PAUSED_BY_AGENCY,
    }),
  };
}

/** Échec de paiement en cours, avant la suspension : à dire au propriétaire sur toutes les pages (W2-13). */
export interface PaymentAlert {
  readonly orgId: string;
  readonly workspaceId: string;
  readonly suspendsAt: Date;
}

export async function paymentAlerts(db: Database, userId: string, now: Date): Promise<PaymentAlert[]> {
  const owned = await asUser(db, userId, (trx) => trx.selectFrom('org_members').select('org_id').where('user_id', '=', userId).where('role', '=', 'owner').execute());
  if (owned.length === 0) return [];
  return asSystem(db, async (trx) => {
    const subs = await trx
      .selectFrom('subscriptions')
      .select(['org_id', 'status', 'past_due_since'])
      .where('org_id', 'in', owned.map((o) => o.org_id))
      .where('status', '=', 'past_due')
      .where('past_due_since', 'is not', null)
      .execute();
    const alerts: PaymentAlert[] = [];
    for (const sub of subs) {
      if (isUnpaidSuspended(sub, now)) continue;
      const first = await trx.selectFrom('workspaces').select('id').where('org_id', '=', sub.org_id).orderBy('created_at').executeTakeFirst();
      if (first === undefined) continue;
      alerts.push({ orgId: sub.org_id, workspaceId: first.id, suspendsAt: new Date((sub.past_due_since as Date).getTime() + UNPAID_SUSPENSION_DAYS * 86_400_000) });
    }
    return alerts;
  });
}

async function orgOf(trx: Tx, userId: string, workspaceId: string): Promise<{ orgId: string; owner: boolean }> {
  const role = await workspaceRole(trx, userId, workspaceId);
  if (role === null) throw new NotFoundError('Espace');
  const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow();
  return { orgId: ws.org_id, owner: role === 'owner' };
}

/** Contact d'un client d'agence : ni le propriétaire, et l'abonnement est celui de l'agence. */
const isAgencyContact = (owner: boolean, orgKind: string) => !owner && orgKind === 'agence';

/** La règle de `BillingOverview.managedByAgency`, pour les écrans qui n'ont besoin que d'elle. */
export async function isManagedByAgency(db: Database, userId: string, workspaceId: string): Promise<boolean> {
  const { orgId, owner } = await asUser(db, userId, (trx) => orgOf(trx, userId, workspaceId));
  const org = await asSystem(db, (trx) => trx.selectFrom('organizations').select('kind').where('id', '=', orgId).executeTakeFirstOrThrow());
  return isAgencyContact(owner, org.kind);
}

/**
 * Un message de facturation arrive par l'adresse de la page : on vérifie à qui il s'adresse.
 * `reference` est l'identifiant lu dans l'adresse (un espace ou un post). Sans référence
 * utilisable, seule une personne qui n'est propriétaire d'aucune organisation et qui est membre
 * d'une agence est traitée comme son contact.
 */
export async function hidesAgencyBilling(db: Database, userId: string, reference: string | null): Promise<boolean> {
  return asSystem(db, async (trx) => {
    if (reference !== null) {
      const workspace =
        (await trx.selectFrom('workspaces').select('org_id').where('id', '=', reference).executeTakeFirst()) ??
        (await trx.selectFrom('posts as p').innerJoin('workspaces as w', 'w.id', 'p.workspace_id').select('w.org_id').where('p.id', '=', reference).executeTakeFirst());
      if (workspace !== undefined) {
        const org = await trx.selectFrom('organizations').select('kind').where('id', '=', workspace.org_id).executeTakeFirstOrThrow();
        const owner = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', workspace.org_id).where('user_id', '=', userId).where('role', '=', 'owner').executeTakeFirst();
        return isAgencyContact(owner !== undefined, org.kind);
      }
    }
    const ownsOne = await trx.selectFrom('org_members').select('org_id').where('user_id', '=', userId).where('role', '=', 'owner').executeTakeFirst();
    if (ownsOne !== undefined) return false;
    const agency = await trx
      .selectFrom('workspace_members as m')
      .innerJoin('workspaces as w', 'w.id', 'm.workspace_id')
      .innerJoin('organizations as o', 'o.id', 'w.org_id')
      .select('o.id')
      .where('m.user_id', '=', userId)
      .where('o.kind', '=', 'agence')
      .executeTakeFirst();
    return agency !== undefined;
  });
}

async function billableAccounts(trx: Tx, orgId: string): Promise<number> {
  const row = await trx
    .selectFrom('social_accounts as a')
    .innerJoin('workspaces as w', 'w.id', 'a.workspace_id')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('w.org_id', '=', orgId)
    .where('a.status', 'in', [...BILLABLE_ACCOUNT_STATUSES])
    .executeTakeFirstOrThrow();
  return row.n;
}

/** Page « Abonnement » : formule, usage par espace (FAC-04), formules proposées. */
export async function billingOverview(db: Database, userId: string, workspaceId: string, now: Date): Promise<BillingOverview> {
  const { orgId, owner } = await asUser(db, userId, (trx) => orgOf(trx, userId, workspaceId));
  // Membre vérifié ci-dessus ; les compteurs portent sur toute l'organisation.
  return asSystem(db, async (trx) => {
    const org = await trx.selectFrom('organizations').select(['name', 'kind', 'trial_ends_at', 'erasure_due_at', 'erasure_reason']).where('id', '=', orgId).executeTakeFirstOrThrow();
    const sub = await trx.selectFrom('subscriptions as s').innerJoin('plans as p', 'p.key', 's.plan_key').selectAll('s').select('p.name as plan_name').where('s.org_id', '=', orgId).executeTakeFirst();
    const plans = await trx.selectFrom('plans').selectAll().where('active', '=', true).orderBy('position').execute();
    const packs = await trx.selectFrom('quota_pack_offers').selectAll().where('active', '=', true).orderBy('key').execute();
    // ROL-02 : hors propriétaire, on ne voit que son espace, jamais le nom ni l'usage des autres clients.
    const workspaces = await trx.selectFrom('workspaces').select(['id', 'name', 'image_budget_monthly']).where('org_id', '=', orgId).$if(!owner, (q) => q.where('id', '=', workspaceId)).orderBy('created_at').execute();
    const managedByAgency = isAgencyContact(owner, org.kind);
    const orgSpaces = await trx.selectFrom('workspaces').select(sql<number>`count(*)::int`.as('n')).where('org_id', '=', orgId).executeTakeFirstOrThrow();
    const usage: WorkspaceUsage[] = [];
    let shared: Quota | null = null;
    for (const w of workspaces) {
      const accounts = await trx
        .selectFrom('social_accounts')
        .select(sql<number>`count(*)::int`.as('n'))
        .where('workspace_id', '=', w.id)
        .where('status', 'in', [...BILLABLE_ACCOUNT_STATUSES])
        .executeTakeFirstOrThrow();
      const full = await allowanceForWorkspace(trx, w.id, now);
      const orgWide = full.mode === 'trial' || full.mode === 'trial_over';
      if (owner && orgWide && orgSpaces.n > 1) shared = full.posts;
      // Plusieurs espaces : le compteur d'essai couvre tout le monde, chacun ne lit que le sien.
      const allowance = managedByAgency || (orgWide && orgSpaces.n > 1) ? ownFigures(full, managedByAgency) : full;
      usage.push({ workspaceId: w.id, workspaceName: w.name, accounts: accounts.n, allowance, imageBudget: w.image_budget_monthly + allowance.imagePacks });
    }
    return {
      orgId,
      orgName: org.name,
      orgKind: org.kind as 'entreprise' | 'agence',
      canManage: owner,
      managedByAgency,
      sharedPosts: shared,
      trialEndsAt: managedByAgency ? null : org.trial_ends_at,
      closureDueAt: !managedByAgency && org.erasure_reason === 'demande' ? org.erasure_due_at : null,
      subscription:
        sub === undefined || managedByAgency
          ? null
          : {
              planKey: sub.plan_key,
              planName: sub.plan_name,
              status: sub.status,
              interval: sub.billing_interval as 'month' | 'year',
              // Hors propriétaire : la quantité totale révélerait la taille des autres clients.
              quantity: owner ? sub.quantity : usage.reduce((total, u) => total + u.accounts, 0),
              periodEnd: sub.current_period_end,
              cancelAtPeriodEnd: sub.cancel_at_period_end,
              overagePolicy: sub.overage_policy as 'suspend' | 'packs',
              pastDueSince: sub.past_due_since,
              pausedUntil: sub.paused_until !== null && sub.paused_until > now ? sub.paused_until : null,
            },
      plans: (managedByAgency ? [] : plans).map((p) => ({
        key: p.key,
        name: p.name,
        postsPerAccount: p.posts_per_account,
        imagesPerAccount: p.images_per_account,
        maxWorkspaces: p.max_workspaces,
        features: p.features,
        // Achetable seulement avec un prix Stripe et un montant affiché.
        monthly: p.stripe_price_monthly !== null && p.price_monthly_cents !== null,
        yearly: p.stripe_price_yearly !== null && p.price_yearly_cents !== null,
        priceMonthlyCents: p.price_monthly_cents,
        priceYearlyCents: p.price_yearly_cents,
      })),
      packs: (managedByAgency ? [] : packs).map((p) => ({ key: p.key, name: p.name, available: p.stripe_price !== null && p.price_cents !== null, priceCents: p.price_cents })),
      usage,
      billableAccounts: owner ? await billableAccounts(trx, orgId) : usage.reduce((total, u) => total + u.accounts, 0),
    };
  });
}

async function requireOwner(db: Database, userId: string, workspaceId: string): Promise<string> {
  const { orgId, owner } = await asUser(db, userId, (trx) => orgOf(trx, userId, workspaceId));
  if (!owner) throw new ForbiddenError('manageBilling');
  return orgId;
}

/** Client Stripe de l'organisation, créé au premier besoin. */
async function customerFor(db: Database, provider: BillingProvider, orgId: string, userId: string): Promise<string> {
  const known = await asSystem(db, (trx) => trx.selectFrom('organizations').select(['stripe_customer_id', 'name']).where('id', '=', orgId).executeTakeFirstOrThrow());
  if (known.stripe_customer_id !== null) return known.stripe_customer_id;
  const owner = await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', userId).executeTakeFirstOrThrow());
  const customerId = await provider.createCustomer({ email: owner.email, name: known.name, orgId });
  await asSystem(db, (trx) => trx.updateTable('organizations').set({ stripe_customer_id: customerId }).where('id', '=', orgId).where('stripe_customer_id', 'is', null).execute());
  return (await asSystem(db, (trx) => trx.selectFrom('organizations').select('stripe_customer_id').where('id', '=', orgId).executeTakeFirstOrThrow())).stripe_customer_id as string;
}

/** FAC-01, FAC-03 : souscription par Stripe Checkout ; renvoie l'adresse de paiement. */
export async function startSubscription(
  db: Database,
  provider: BillingProvider,
  userId: string,
  workspaceId: string,
  input: { readonly planKey: string; readonly interval: 'month' | 'year' },
  urls: { readonly success: string; readonly cancel: string },
  now: Date,
): Promise<string> {
  const orgId = await requireOwner(db, userId, workspaceId);
  const plan = await asSystem(db, (trx) => trx.selectFrom('plans').selectAll().where('key', '=', input.planKey).where('active', '=', true).executeTakeFirst());
  const priceId = input.interval === 'year' ? plan?.stripe_price_yearly : plan?.stripe_price_monthly;
  const displayed = input.interval === 'year' ? plan?.price_yearly_cents : plan?.price_monthly_cents;
  if (plan === undefined || !priceId || displayed === null || displayed === undefined) throw new RefusedError('formule_indisponible', 'Cette formule n’est pas encore proposée à la souscription.');
  // Paiement réel : jamais sans l'identité de l'éditeur, qui figure sur les CGV et les factures.
  if (provider.name === 'stripe' && !(await loadLegalIdentity(db)).complete) throw new RefusedError('vente_non_ouverte', 'La souscription en ligne ouvrira très prochainement.');
  const existing = await asSystem(db, (trx) => trx.selectFrom('subscriptions').select('status').where('org_id', '=', orgId).where('status', 'in', ['active', 'past_due', 'unpaid']).executeTakeFirst());
  if (existing !== undefined) throw new RefusedError('deja_abonne', 'L’organisation a déjà un abonnement : changez de formule depuis le portail.');
  if (plan.max_workspaces !== null) {
    const max = plan.max_workspaces;
    const count = await asSystem(db, (trx) => trx.selectFrom('workspaces').select(sql<number>`count(*)::int`.as('n')).where('org_id', '=', orgId).executeTakeFirstOrThrow());
    if (count.n > max) throw new RefusedError('trop_d_espaces', `Votre organisation compte ${count.n} espaces et la formule ${plan.name} en permet ${max} : choisissez la formule Agence.`);
  }
  const quantity = Math.max(1, await asSystem(db, (trx) => billableAccounts(trx, orgId)));
  const customerId = await customerFor(db, provider, orgId, userId);
  // Paiement commencé : aucune suppression ne part pendant qu'il aboutit.
  await asSystem(db, (trx) => trx.updateTable('organizations').set({ payment_pending_until: paymentPendingUntil(now) }).where('id', '=', orgId).execute());
  const { url } = await provider.createCheckout({
    mode: 'subscription',
    customerId,
    priceId,
    quantity,
    successUrl: urls.success,
    cancelUrl: urls.cancel,
    metadata: { org_id: orgId, plan_key: plan.key },
  });
  await asUser(db, userId, (trx) => audit(trx, { workspaceId, actorUserId: userId, action: 'abonnement.paiement_demande', entity: 'organization', entityId: orgId, details: { plan: plan.key, interval: input.interval, quantity }, at: now }));
  return url;
}

/** FAC-05 : portail Stripe (moyen de paiement, factures, changement de formule, résiliation). */
export async function openBillingPortal(db: Database, provider: BillingProvider, userId: string, workspaceId: string, returnUrl: string): Promise<string> {
  const orgId = await requireOwner(db, userId, workspaceId);
  const org = await asSystem(db, (trx) => trx.selectFrom('organizations').select('stripe_customer_id').where('id', '=', orgId).executeTakeFirstOrThrow());
  if (org.stripe_customer_id === null) throw new RefusedError('pas_de_client', 'Aucun abonnement à gérer pour l’instant.');
  return (await provider.createPortal({ customerId: org.stripe_customer_id, returnUrl })).url;
}

/** FAC-04 : au plafond, rédaction suspendue ou packs supplémentaires. */
export async function setOveragePolicy(db: Database, userId: string, workspaceId: string, policy: 'suspend' | 'packs', now: Date): Promise<void> {
  if (policy !== 'suspend' && policy !== 'packs') throw new RefusedError('choix_inconnu', 'Choix inconnu.');
  const orgId = await requireOwner(db, userId, workspaceId);
  const updated = await asSystem(db, (trx) => trx.updateTable('subscriptions').set({ overage_policy: policy }).where('org_id', '=', orgId).returning('org_id').executeTakeFirst());
  if (updated === undefined) throw new RefusedError('pas_abonne', 'Ce réglage s’applique à un abonnement en cours.');
  await asUser(db, userId, (trx) => audit(trx, { workspaceId, actorUserId: userId, action: 'abonnement.depassement', entity: 'organization', entityId: orgId, details: { policy }, at: now }));
}

/** FAC-04 : achat d'un pack pour l'espace, valable sur la période en cours. */
export async function buyQuotaPack(
  db: Database,
  provider: BillingProvider,
  userId: string,
  workspaceId: string,
  offerKey: string,
  urls: { readonly success: string; readonly cancel: string },
): Promise<string> {
  const orgId = await requireOwner(db, userId, workspaceId);
  const sub = await asSystem(db, (trx) => trx.selectFrom('subscriptions').select(['status', 'overage_policy']).where('org_id', '=', orgId).executeTakeFirst());
  if (sub === undefined || sub.status !== 'active') throw new RefusedError('pas_abonne', 'Les packs s’ajoutent à un abonnement en cours.');
  if (sub.overage_policy !== 'packs') throw new RefusedError('packs_non_choisis', 'Choisissez d’abord « packs supplémentaires » au plafond.');
  const offer = await asSystem(db, (trx) => trx.selectFrom('quota_pack_offers').selectAll().where('key', '=', offerKey).where('active', '=', true).executeTakeFirst());
  if (offer === undefined || offer.stripe_price === null || offer.price_cents === null) throw new RefusedError('pack_indisponible', 'Ce pack n’est pas encore proposé.');
  const customerId = await customerFor(db, provider, orgId, userId);
  const { url } = await provider.createCheckout({
    mode: 'payment',
    customerId,
    priceId: offer.stripe_price,
    quantity: 1,
    successUrl: urls.success,
    cancelUrl: urls.cancel,
    metadata: { org_id: orgId, workspace_id: workspaceId, offer_key: offer.key, user_id: userId },
  });
  return url;
}

/**
 * Le client paie : la suppression programmée pour fin de conservation tombe tout de suite, sans
 * attendre la tâche horaire (W2-08). Une fermeture demandée a sa propre règle (`liftOrgClosure`).
 */
async function clearRetention(trx: Tx, orgId: string): Promise<void> {
  await trx
    .updateTable('organizations')
    .set({ erasure_due_at: null, erasure_reason: null, erasure_notices: [], erasure_last_notice_at: null })
    .where('id', '=', orgId)
    .where('erasure_reason', 'in', ['essai', 'resiliation', 'impaye'])
    .execute();
}

/** Applique un événement de facturation, une seule fois ; renvoie false s'il était déjà traité. */
export async function applyBillingEvent(db: Database, event: BillingEvent, now: Date): Promise<boolean> {
  return asSystem(db, async (trx) => {
    const fresh = await trx.insertInto('billing_events').values({ id: event.eventId, type: event.kind, received_at: now }).onConflict((oc) => oc.column('id').doNothing()).returning('id').executeTakeFirst();
    if (fresh === undefined) return false;
    switch (event.kind) {
      case 'subscription': {
        // Verrou de l'organisation : une purge en cours se termine d'abord, ou n'a pas lieu.
        const org =
          event.orgId !== null
            ? await trx.selectFrom('organizations').select(['id', 'erasure_reason']).where('id', '=', event.orgId).forUpdate().executeTakeFirst()
            : await trx.selectFrom('organizations').select(['id', 'erasure_reason']).where('stripe_customer_id', '=', event.customerId).forUpdate().executeTakeFirst();
        if (org === undefined) {
          // Un abonnement qui court pour une organisation disparue continuerait d'être prélevé.
          if (event.status === 'active' || event.status === 'past_due' || event.status === 'unpaid') {
            await alertEditor(trx, 'paiement_orphelin', { cause: 'abonnement', subscriptionId: event.subscriptionId, customerId: event.customerId, status: event.status }, now);
          }
          return true;
        }
        const plan = await trx
          .selectFrom('plans')
          .select('key')
          .where((eb) => eb.or([eb('stripe_price_monthly', '=', event.priceId), eb('stripe_price_yearly', '=', event.priceId)]))
          .executeTakeFirst();
        const current = await trx
          .selectFrom('subscriptions')
          .select(['plan_key', 'past_due_since', 'stripe_subscription_id', 'status', 'current_period_start', 'quantity', 'paid_quantity', 'last_event_at', 'first_paid_at'])
          .where('org_id', '=', org.id)
          .executeTakeFirst();
        if (event.status === 'incomplete') await trx.updateTable('organizations').set({ payment_pending_until: paymentPendingUntil(now) }).where('id', '=', org.id).execute();
        // Stripe ne garantit pas l'ordre : un état ancien de cet abonnement n'écrase pas un état récent.
        if (current?.stripe_subscription_id === event.subscriptionId && event.occurredAt !== undefined && current.last_event_at !== null && event.occurredAt.getTime() < current.last_event_at.getTime()) return true;
        // Stripe ne garantit pas l'ordre des événements : celui d'un autre abonnement ne remplace
        // le courant que s'il s'agit d'un abonnement plus récent.
        if (current?.stripe_subscription_id != null && current.stripe_subscription_id !== event.subscriptionId) {
          const currentEnded = current.status === 'canceled' || current.status === 'incomplete';
          const start = event.periodStart.getTime();
          const currentStart = current.current_period_start.getTime();
          // Une tentative non aboutie n'efface pas la fin de l'abonnement : la durée de conservation en part.
          const failedAttempt = event.status === 'incomplete' && current.status === 'canceled';
          const replaces = currentEnded ? event.status !== 'canceled' && !failedAttempt && start >= currentStart : event.status === 'active' && start > currentStart;
          if (!replaces) return true;
        }
        const planKey = plan?.key ?? current?.plan_key;
        if (planKey === undefined) return true;
        const samePeriod = current !== undefined && current.stripe_subscription_id === event.subscriptionId && current.current_period_start.getTime() === event.periodStart.getTime();
        const values = {
          plan_key: planKey,
          stripe_subscription_id: event.subscriptionId,
          status: event.status,
          billing_interval: event.interval,
          quantity: event.quantity,
          // Déjà payé sur cette période : un compte rétabli n'est pas refacturé.
          paid_quantity: samePeriod ? Math.max(current.paid_quantity ?? current.quantity, event.quantity) : event.quantity,
          current_period_start: event.periodStart,
          current_period_end: event.periodEnd,
          cancel_at_period_end: event.cancelAtPeriodEnd,
          // Une résiliation pendant un impayé garde la date de l'impayé : la suspension continue.
          past_due_since:
            event.status === 'past_due' || event.status === 'unpaid' ? (current?.past_due_since ?? now) : event.status === 'canceled' ? (current?.past_due_since ?? null) : null,
          last_event_at: event.occurredAt ?? now,
          updated_at: now,
          ...(event.status === 'active' && { reminders_sent: [] as string[] }),
          // Un abonnement actif chez Stripe a réglé sa première facture (pas d'essai côté Stripe).
          ...(event.status === 'active' && { first_paid_at: current?.first_paid_at ?? now }),
          // La pause appartient à l'abonnement qui l'a reçue : un nouvel abonnement ou une résiliation l'efface.
          ...((event.status === 'canceled' || current?.stripe_subscription_id !== event.subscriptionId) && { paused_until: null, paused_at: null }),
        };
        await trx.insertInto('subscriptions').values({ org_id: org.id, ...values }).onConflict((oc) => oc.column('org_id').doUpdateSet(values)).execute();
        const unpaidCancel = event.status === 'canceled' && values.past_due_since !== null;
        const status = event.status === 'past_due' ? 'past_due' : event.status === 'unpaid' || unpaidCancel ? 'suspended' : 'active';
        await trx
          .updateTable('organizations')
          .set({ status, stripe_customer_id: event.customerId, ...(event.status === 'active' && { payment_pending_until: null }) })
          .where('id', '=', org.id)
          .execute();
        if (event.status === 'active') await clearRetention(trx, org.id);
        // Un abonnement qui continue annule la fermeture, quel que soit le chemin.
        if (org.erasure_reason === 'demande' && subscriptionContinues({ status: event.status, cancelAtPeriodEnd: event.cancelAtPeriodEnd, currentPeriodEnd: event.periodEnd })) {
          await liftOrgClosure(trx, org.id, status, now);
        }
        return true;
      }
      case 'payment_failed': {
        const failed = await trx
          .updateTable('subscriptions')
          .set((eb) => ({ status: 'past_due', past_due_since: eb.fn.coalesce('past_due_since', eb.val(now)), updated_at: now }))
          .where('stripe_subscription_id', '=', event.subscriptionId)
          .where('status', '<>', 'canceled')
          .returning('org_id')
          .executeTakeFirst();
        if (failed !== undefined) await trx.updateTable('organizations').set({ status: 'past_due' }).where('id', '=', failed.org_id).where('status', '=', 'active').execute();
        return true;
      }
      case 'payment_succeeded': {
        const owner = await trx.selectFrom('subscriptions').select('org_id').where('stripe_subscription_id', '=', event.subscriptionId).executeTakeFirst();
        const org = owner === undefined ? undefined : await trx.selectFrom('organizations').select(['id', 'erasure_reason']).where('id', '=', owner.org_id).forUpdate().executeTakeFirst();
        if (org === undefined) {
          // Client connu : l'événement d'abonnement arrive simplement après. Sinon, de l'argent reçu pour personne.
          const known = event.customerId === undefined ? undefined : await trx.selectFrom('organizations').select('id').where('stripe_customer_id', '=', event.customerId).executeTakeFirst();
          if (known === undefined) await alertEditor(trx, 'paiement_orphelin', { cause: 'paiement', subscriptionId: event.subscriptionId, customerId: event.customerId ?? null }, now);
          return true;
        }
        const paid = await trx
          .updateTable('subscriptions')
          .set((eb) => ({ status: 'active', past_due_since: null, reminders_sent: [], first_paid_at: eb.fn.coalesce('first_paid_at', eb.val(now)), updated_at: now }))
          .where('stripe_subscription_id', '=', event.subscriptionId)
          .where('status', 'in', ['past_due', 'unpaid', 'incomplete', 'active'])
          .returning(['org_id', 'cancel_at_period_end', 'current_period_end'])
          .executeTakeFirst();
        if (paid !== undefined) {
          // Le règlement lève la suspension (FAC-06) : rédaction et publication reprennent.
          await trx.updateTable('organizations').set({ status: 'active', payment_pending_until: null }).where('id', '=', paid.org_id).execute();
          await clearRetention(trx, paid.org_id);
          if (org.erasure_reason === 'demande' && subscriptionContinues({ status: 'active', cancelAtPeriodEnd: paid.cancel_at_period_end, currentPeriodEnd: paid.current_period_end })) {
            await liftOrgClosure(trx, paid.org_id, 'active', now);
          }
        }
        return true;
      }
      case 'pack_paid': {
        const offer = await trx.selectFrom('quota_pack_offers').selectAll().where('key', '=', event.offerKey).executeTakeFirst();
        const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', event.workspaceId).executeTakeFirst();
        const sub = ws === undefined ? undefined : await trx.selectFrom('subscriptions').select(['current_period_start', 'current_period_end']).where('org_id', '=', ws.org_id).executeTakeFirst();
        // Un pack payé pour un espace disparu : à rembourser, l'éditeur doit le savoir.
        if (ws === undefined) await alertEditor(trx, 'paiement_orphelin', { cause: 'pack', workspaceId: event.workspaceId, ref: event.ref }, now);
        if (offer === undefined || sub === undefined) return true;
        // Le pack vaut pour le mois de quota en cours (RÈG-20).
        const window = quotaWindow(sub.current_period_start, sub.current_period_end, now);
        await trx
          .insertInto('quota_packs')
          .values({
            workspace_id: event.workspaceId,
            offer_key: offer.key,
            posts: offer.posts,
            images: offer.images,
            period_start: window.start,
            period_end: window.end,
            stripe_ref: event.ref,
            purchased_by: event.userId,
            created_at: now,
          })
          .onConflict((oc) => oc.column('stripe_ref').doNothing())
          .execute();
        return true;
      }
      default:
        return true;
    }
  });
}

/**
 * FAC-02 : quantité facturée = comptes en état de publier, un au minimum. Un ajout est au
 * prorata, un retrait compte à la période suivante, et un compte rétabli dans la période
 * n'est pas facturé une seconde fois.
 */
export async function syncSubscriptionQuantities(db: Database, provider: BillingProvider, now: Date): Promise<{ updated: string[] }> {
  const subs = await asSystem(db, (trx) => trx.selectFrom('subscriptions').select(['org_id', 'stripe_subscription_id', 'quantity', 'paid_quantity']).where('status', 'in', ['active', 'past_due']).execute());
  const updated: string[] = [];
  for (const sub of subs) {
    if (sub.stripe_subscription_id === null) continue;
    const accounts = Math.max(1, await asSystem(db, (trx) => billableAccounts(trx, sub.org_id)));
    if (accounts === sub.quantity) continue;
    const paid = Math.max(sub.paid_quantity ?? sub.quantity, sub.quantity);
    if (accounts < sub.quantity) {
      await provider.updateQuantity({ subscriptionId: sub.stripe_subscription_id, quantity: accounts, prorate: false });
    } else {
      if (sub.quantity < paid) await provider.updateQuantity({ subscriptionId: sub.stripe_subscription_id, quantity: Math.min(accounts, paid), prorate: false });
      if (accounts > paid) await provider.updateQuantity({ subscriptionId: sub.stripe_subscription_id, quantity: accounts, prorate: true });
    }
    await asSystem(db, (trx) => trx.updateTable('subscriptions').set({ quantity: accounts, paid_quantity: Math.max(paid, accounts), updated_at: now }).where('org_id', '=', sub.org_id).execute());
    updated.push(sub.org_id);
  }
  return { updated };
}

/** FAC-06 : relances à J+3 et J+7 ; à J+14, suspension (prise en compte par allowanceForWorkspace). */
export const DUNNING_STEPS = [
  { key: 'j3', days: 3 },
  { key: 'j7', days: 7 },
  { key: 'j14', days: UNPAID_SUSPENSION_DAYS },
] as const;

export interface DunningNotice {
  readonly orgId: string;
  readonly step: (typeof DUNNING_STEPS)[number]['key'];
  readonly ownerIds: readonly string[];
}

/** Relances dues ; chacune n'est renvoyée qu'une fois par impayé. L'appelant envoie les messages. */
export async function dueDunningNotices(db: Database, now: Date): Promise<DunningNotice[]> {
  return asSystem(db, async (trx) => {
    const subs = await trx.selectFrom('subscriptions').select(['org_id', 'past_due_since', 'reminders_sent']).where('past_due_since', 'is not', null).where('status', 'in', ['past_due', 'unpaid']).execute();
    const notices: DunningNotice[] = [];
    for (const sub of subs) {
      const days = (now.getTime() - (sub.past_due_since as Date).getTime()) / 86_400_000;
      const step = [...DUNNING_STEPS].reverse().find((s) => days >= s.days && !sub.reminders_sent.includes(s.key));
      if (step === undefined) continue;
      // Les relances plus anciennes sont considérées comme faites (pas de rafale).
      const done = DUNNING_STEPS.filter((s) => s.days <= step.days).map((s) => s.key);
      await trx.updateTable('subscriptions').set({ reminders_sent: [...new Set([...sub.reminders_sent, ...done])] }).where('org_id', '=', sub.org_id).execute();
      if (step.key === 'j14') await trx.updateTable('organizations').set({ status: 'suspended' }).where('id', '=', sub.org_id).execute();
      const owners = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', sub.org_id).where('role', '=', 'owner').execute();
      notices.push({ orgId: sub.org_id, step: step.key, ownerIds: owners.map((o) => o.user_id) });
    }
    return notices;
  });
}

export interface UsageExportRow {
  readonly workspaceName: string;
  /** Mois civil, « AAAA-MM ». */
  readonly month: string;
  readonly posts: number;
  readonly images: number;
  readonly aiCostEur: number;
}

/**
 * FAC-07 : usage par espace et par mois civil, sur 12 mois, pour la refacturation des
 * agences à leurs clients (hors de l'outil). Réservé au propriétaire de l'organisation.
 */
export async function usageExport(db: Database, userId: string, workspaceId: string, now: Date, usdToEur: number): Promise<{ readonly orgName: string; readonly rows: readonly UsageExportRow[] }> {
  const orgId = await requireOwner(db, userId, workspaceId);
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
  return asSystem(db, async (trx) => {
    const org = await trx.selectFrom('organizations').select('name').where('id', '=', orgId).executeTakeFirstOrThrow();
    const rows = await trx
      .selectFrom('ai_usage as u')
      .innerJoin('workspaces as w', 'w.id', 'u.workspace_id')
      .select([
        'w.name as workspace_name',
        sql<string>`to_char(date_trunc('month', u.at at time zone 'Europe/Paris'), 'YYYY-MM')`.as('month'),
        sql<number>`(count(*) filter (where u.kind = 'text' and u.counted_in_quota))::int`.as('posts'),
        sql<number>`(coalesce(sum(u.units) filter (where u.kind = 'image' and u.counted_in_quota), 0))::int`.as('images'),
        sql<number>`coalesce(sum(u.cost_usd), 0)::float8`.as('cost_usd'),
      ])
      .where('w.org_id', '=', orgId)
      .where('u.at', '>=', since)
      .groupBy(['w.name', sql`2`])
      .orderBy('w.name')
      .orderBy(sql`2`)
      .execute();
    return {
      orgName: org.name,
      rows: rows.map((r) => ({ workspaceName: r.workspace_name, month: r.month, posts: r.posts, images: r.images, aiCostEur: Math.round(r.cost_usd * usdToEur * 100) / 100 })),
    };
  });
}

// --- M13 : motif de résiliation, avant le portail (docs/cadrage/02-ce-qui-manque.md) ---

export const CANCELLATION_REASONS = ['trop_cher', 'pas_de_resultats', 'textes_a_retoucher', 'plus_le_temps', 'autre_outil', 'arret_activite', 'autre'] as const;
export type CancellationReason = (typeof CANCELLATION_REASONS)[number];

export const CANCELLATION_REASON_LABELS: Readonly<Record<CancellationReason, string>> = {
  trop_cher: 'C’est trop cher pour ce que ça m’apporte',
  pas_de_resultats: 'Je ne vois pas assez de résultats',
  textes_a_retoucher: 'Les textes demandent trop de retouches',
  plus_le_temps: 'Je n’ai plus le temps de valider',
  autre_outil: 'Je passe à un autre outil',
  arret_activite: 'J’arrête ou je mets en pause mon activité',
  autre: 'Autre raison',
};

export function isCancellationReason(value: string): value is CancellationReason {
  return (CANCELLATION_REASONS as readonly string[]).includes(value);
}

/**
 * Le propriétaire donne son motif avant d'ouvrir le portail. Rien ne l'empêche de résilier
 * ensuite : le motif sert à lui proposer une solution adaptée, et à l'éditeur à comprendre.
 */
export async function recordCancellationReason(db: Database, userId: string, workspaceId: string, reason: string, comment: string | null, now: Date): Promise<CancellationReason> {
  if (!isCancellationReason(reason)) throw new RefusedError('motif_requis', 'Choisissez la raison principale.');
  const orgId = await requireOwner(db, userId, workspaceId);
  const text = (comment ?? '').trim().slice(0, 1000);
  await asSystem(db, (trx) => trx.insertInto('cancellation_feedback').values({ org_id: orgId, user_id: userId, reason, comment: text === '' ? null : text, at: now }).execute());
  await asUser(db, userId, (trx) => audit(trx, { workspaceId, actorUserId: userId, action: 'abonnement.motif_resiliation', entity: 'organization', entityId: orgId, details: { reason }, at: now }));
  return reason;
}

/** Back-office : motifs donnés depuis une date, du plus fréquent au moins fréquent. */
export async function cancellationReasonCounts(db: Database, since: Date): Promise<readonly { readonly reason: CancellationReason; readonly count: number; readonly comments: readonly string[] }[]> {
  const rows = await asSystem(db, (trx) => trx.selectFrom('cancellation_feedback').select(['reason', 'comment']).where('at', '>=', since).orderBy('at', 'desc').execute());
  const byReason = new Map<CancellationReason, { count: number; comments: string[] }>();
  for (const row of rows) {
    if (!isCancellationReason(row.reason)) continue;
    const entry = byReason.get(row.reason) ?? { count: 0, comments: [] };
    entry.count += 1;
    if (row.comment !== null && entry.comments.length < 5) entry.comments.push(row.comment);
    byReason.set(row.reason, entry);
  }
  return [...byReason.entries()].map(([reason, e]) => ({ reason, ...e })).sort((a, b) => b.count - a.count);
}

// --- M13 : pause de 1 à 3 mois au lieu d'une résiliation (docs/cadrage/02-ce-qui-manque.md) ---

export const PAUSE_MONTHS = [1, 2, 3] as const;

/** Même jour, `months` mois plus tard (fin de mois ramenée au dernier jour). */
export function addMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const last = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, last));
  return result;
}

/**
 * Pause : le prélèvement est suspendu chez Stripe jusqu'à la date de reprise ; ni rédaction ni
 * publication entre-temps, les données sont gardées, la reprise est automatique.
 */
export async function pauseSubscription(db: Database, provider: BillingProvider, userId: string, workspaceId: string, months: number, now: Date): Promise<Date> {
  if (!(PAUSE_MONTHS as readonly number[]).includes(months)) throw new RefusedError('pause_duree', 'Choisissez une pause d’un, deux ou trois mois.');
  const orgId = await requireOwner(db, userId, workspaceId);
  const sub = await asSystem(db, (trx) => trx.selectFrom('subscriptions').select(['status', 'stripe_subscription_id', 'paused_until', 'cancel_at_period_end']).where('org_id', '=', orgId).executeTakeFirst());
  if (sub === undefined || sub.status !== 'active' || sub.stripe_subscription_id === null) throw new RefusedError('pas_abonne', 'La pause s’applique à un abonnement en cours, à jour de paiement.');
  if (sub.cancel_at_period_end) throw new RefusedError('pause_resiliation', 'Annulez d’abord la résiliation programmée.');
  if (provider.pauseSubscription === undefined) throw new RefusedError('paiement-indisponible', 'La pause n’est pas disponible pour le moment.');
  const until = addMonths(now, months);
  await provider.pauseSubscription({ subscriptionId: sub.stripe_subscription_id, resumesAt: until });
  await asSystem(db, (trx) => trx.updateTable('subscriptions').set({ paused_until: until, paused_at: now, updated_at: now }).where('org_id', '=', orgId).execute());
  await asUser(db, userId, (trx) => audit(trx, { workspaceId, actorUserId: userId, action: 'abonnement.pause', entity: 'organization', entityId: orgId, details: { months, until: until.toISOString() }, at: now }));
  return until;
}

/** Reprise avant la date prévue. */
export async function resumeSubscription(db: Database, provider: BillingProvider, userId: string, workspaceId: string, now: Date): Promise<void> {
  const orgId = await requireOwner(db, userId, workspaceId);
  const sub = await asSystem(db, (trx) => trx.selectFrom('subscriptions').select(['stripe_subscription_id', 'paused_until', 'paused_at', 'current_period_start']).where('org_id', '=', orgId).executeTakeFirst());
  if (sub === undefined || sub.paused_until === null || sub.paused_until <= now) throw new RefusedError('pas_en_pause', 'L’abonnement n’est pas en pause.');
  // Un renouvellement tombé pendant la pause a vu sa facture annulée : sans nouvelle période
  // facturée maintenant, le reste de cette période serait offert (pause puis reprise le lendemain).
  const restartBilling = sub.paused_at !== null && sub.current_period_start.getTime() > sub.paused_at.getTime();
  if (sub.stripe_subscription_id !== null && provider.pauseSubscription !== undefined) await provider.pauseSubscription({ subscriptionId: sub.stripe_subscription_id, resumesAt: null, restartBilling });
  await asSystem(db, (trx) => trx.updateTable('subscriptions').set({ paused_until: null, paused_at: null, updated_at: now }).where('org_id', '=', orgId).execute());
  await asUser(db, userId, (trx) => audit(trx, { workspaceId, actorUserId: userId, action: 'abonnement.reprise', entity: 'organization', entityId: orgId, details: {}, at: now }));
}

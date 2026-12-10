/**
 * Fournisseur de paiement (FAC-01, FAC-02, FAC-05) : Stripe par son API REST, ou simulé
 * (BILLING_MODE=fake) pour le développement et les tests.
 *
 * - Souscription : Stripe Checkout (carte et prélèvement SEPA, TVA calculée par Stripe,
 *   numéro de TVA intracommunautaire collecté pour l'autoliquidation, codes promo FAC-03).
 * - Portail client Stripe : moyen de paiement, factures, résiliation (FAC-05).
 * - Quantité facturée = comptes actifs (FAC-02) : ajout au prorata, retrait à la période
 *   suivante.
 * - Événements : signature vérifiée (HMAC-SHA256, 5 minutes de tolérance), puis traduits en
 *   événements internes (BillingEvent) : le reste du code ne dépend pas de Stripe.
 *
 * La facture électronique passe par une plateforme agréée raccordée à Stripe (FAC-01, M10) :
 * hors du code, à brancher côté Stripe.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface CheckoutRequest {
  readonly mode: 'subscription' | 'payment';
  readonly customerId: string;
  readonly priceId: string;
  readonly quantity: number;
  readonly successUrl: string;
  readonly cancelUrl: string;
  /** Recopié sur la session et l'abonnement : relie l'événement à l'organisation. */
  readonly metadata: Readonly<Record<string, string>>;
}

export interface BillingProvider {
  readonly name: 'stripe' | 'simulation';
  createCustomer(input: { readonly email: string; readonly name: string; readonly orgId: string }): Promise<string>;
  updateCustomerEmail(input: { readonly customerId: string; readonly email: string }): Promise<void>;
  createCheckout(request: CheckoutRequest): Promise<{ readonly url: string }>;
  createPortal(input: { readonly customerId: string; readonly returnUrl: string }): Promise<{ readonly url: string }>;
  updateQuantity(input: { readonly subscriptionId: string; readonly quantity: number; readonly prorate: boolean }): Promise<void>;
  /** Abonnements non terminés du client chez le fournisseur : la vérité avant toute suppression. */
  openSubscriptions(customerId: string): Promise<readonly ProviderSubscription[]>;
  /** Annule tout de suite, sans facture de solde. Sans effet sur un abonnement déjà terminé ou inconnu. */
  cancelSubscription(subscriptionId: string): Promise<void>;
  /**
   * M13 : suspend le prélèvement jusqu'à `resumesAt` (aucune facture entre-temps) ; null le reprend
   * tout de suite. `restartBilling` : une nouvelle période commence et se facture maintenant, sans
   * prorata (le renouvellement tombé pendant la pause a été annulé).
   */
  pauseSubscription?(input: { readonly subscriptionId: string; readonly resumesAt: Date | null; readonly restartBilling?: boolean }): Promise<void>;
  /**
   * M15 : offre un mois sur la prochaine facture de l'abonnement (coupon du montant d'un mois hors
   * taxes, utilisable une fois), en plus des remises déjà en place. `reference` rend l'appel
   * rejouable sans double crédit. Renvoie la référence du coupon chez le fournisseur.
   */
  grantFreeMonth?(input: { readonly subscriptionId: string; readonly reference: string }): Promise<string>;
}

/** Abonnement vu chez le fournisseur. */
export interface ProviderSubscription {
  readonly id: string;
  readonly status: 'incomplete' | 'active' | 'past_due' | 'unpaid';
  readonly cancelAtPeriodEnd: boolean;
  readonly currentPeriodEnd: Date | null;
}

export class BillingError extends Error {
  override readonly name = 'BillingError';
  /** Statut HTTP de la réponse du fournisseur, s'il a répondu. */
  readonly httpStatus: number | null;

  constructor(message: string, httpStatus: number | null = null) {
    super(message);
    this.httpStatus = httpStatus;
  }
}

/** Événement de facturation, indépendant de Stripe. */
export type BillingEvent =
  | {
      readonly kind: 'subscription';
      readonly eventId: string;
      readonly orgId: string | null;
      readonly customerId: string;
      readonly subscriptionId: string;
      readonly priceId: string;
      readonly quantity: number;
      readonly status: 'incomplete' | 'active' | 'past_due' | 'unpaid' | 'canceled';
      readonly interval: 'month' | 'year';
      readonly periodStart: Date;
      readonly periodEnd: Date;
      readonly cancelAtPeriodEnd: boolean;
      /** Date de l'événement chez le fournisseur : un événement plus ancien que le dernier appliqué est ignoré. */
      readonly occurredAt?: Date;
    }
  | { readonly kind: 'payment_failed'; readonly eventId: string; readonly subscriptionId: string }
  | { readonly kind: 'payment_succeeded'; readonly eventId: string; readonly subscriptionId: string; readonly customerId?: string }
  | { readonly kind: 'pack_paid'; readonly eventId: string; readonly workspaceId: string; readonly offerKey: string; readonly userId: string | null; readonly ref: string }
  | { readonly kind: 'ignored'; readonly eventId: string; readonly type: string };

/** Paramètres d'un formulaire Stripe : objets et listes à plat (« a[b][0]=… »). */
export function formEncode(value: Record<string, unknown>, prefix = ''): string[] {
  const parts: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    const name = prefix === '' ? key : `${prefix}[${key}]`;
    if (item === undefined || item === null) continue;
    if (Array.isArray(item)) item.forEach((v, i) => parts.push(...(typeof v === 'object' && v !== null ? formEncode(v as Record<string, unknown>, `${name}[${i}]`) : [`${encodeURIComponent(`${name}[${i}]`)}=${encodeURIComponent(String(v))}`])));
    else if (typeof item === 'object') parts.push(...formEncode(item as Record<string, unknown>, name));
    else parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(item))}`);
  }
  return parts;
}

/**
 * Version de l'API Stripe, fixée pour que le comportement ne dépende pas du réglage du compte.
 * Le webhook se déclare avec la même version (docs/deploiement.md).
 */
export const STRIPE_API_VERSION = '2026-11-18.endive';

export class StripeBilling implements BillingProvider {
  readonly name = 'stripe';
  readonly #secretKey: string;
  readonly #fetch: typeof fetch;

  constructor(options: { readonly secretKey: string; readonly fetch?: typeof fetch }) {
    this.#secretKey = options.secretKey;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  async #call(method: 'GET' | 'POST' | 'DELETE', path: string, body?: Record<string, unknown>, idempotencyKey?: string): Promise<Record<string, unknown>> {
    const response = await this.#fetch(`https://api.stripe.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.#secretKey}`,
        'Stripe-Version': STRIPE_API_VERSION,
        ...(body && { 'Content-Type': 'application/x-www-form-urlencoded' }),
        ...(idempotencyKey !== undefined && { 'Idempotency-Key': idempotencyKey }),
      },
      ...(body && { body: formEncode(body).join('&') }),
      signal: AbortSignal.timeout(20_000),
    }).catch((error: unknown) => {
      throw new BillingError(`Stripe injoignable (${error instanceof Error ? error.message : String(error)})`);
    });
    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const message = (json['error'] as { message?: string } | undefined)?.message ?? `HTTP ${response.status}`;
      throw new BillingError(`Stripe a refusé la demande : ${message}`, response.status);
    }
    return json;
  }

  async createCustomer(input: { email: string; name: string; orgId: string }): Promise<string> {
    const customer = await this.#call('POST', '/v1/customers', { email: input.email, name: input.name, metadata: { org_id: input.orgId }, preferred_locales: ['fr'] });
    return String(customer['id']);
  }

  async updateCustomerEmail(input: { customerId: string; email: string }): Promise<void> {
    await this.#call('POST', `/v1/customers/${encodeURIComponent(input.customerId)}`, { email: input.email });
  }

  async createCheckout(request: CheckoutRequest): Promise<{ url: string }> {
    const session = await this.#call('POST', '/v1/checkout/sessions', {
      mode: request.mode,
      customer: request.customerId,
      line_items: [{ price: request.priceId, quantity: request.quantity }],
      success_url: request.successUrl,
      cancel_url: request.cancelUrl,
      metadata: request.metadata,
      locale: 'fr',
      allowed_payment_method_types: request.mode === 'subscription' ? ['card', 'sepa_debit'] : ['card'],
      automatic_tax: { enabled: true },
      tax_id_collection: { enabled: true },
      billing_address_collection: 'required',
      customer_update: { address: 'auto', name: 'auto' },
      ...(request.mode === 'subscription' && { allow_promotion_codes: true, subscription_data: { metadata: request.metadata } }),
      ...(request.mode === 'payment' && { invoice_creation: { enabled: true } }),
    });
    if (typeof session['url'] !== 'string') throw new BillingError('Stripe n’a pas renvoyé d’adresse de paiement.');
    return { url: session['url'] };
  }

  async createPortal(input: { customerId: string; returnUrl: string }): Promise<{ url: string }> {
    const session = await this.#call('POST', '/v1/billing_portal/sessions', { customer: input.customerId, return_url: input.returnUrl, locale: 'fr' });
    return { url: String(session['url']) };
  }

  async updateQuantity(input: { subscriptionId: string; quantity: number; prorate: boolean }): Promise<void> {
    const subscription = await this.#call('GET', `/v1/subscriptions/${encodeURIComponent(input.subscriptionId)}`);
    const item = ((subscription['items'] as { data?: { id: string }[] } | undefined)?.data ?? [])[0];
    if (item === undefined) throw new BillingError('Abonnement Stripe sans ligne.');
    await this.#call('POST', `/v1/subscription_items/${encodeURIComponent(item.id)}`, { quantity: input.quantity, proration_behavior: input.prorate ? 'create_prorations' : 'none' });
  }

  async openSubscriptions(customerId: string): Promise<readonly ProviderSubscription[]> {
    const open: ProviderSubscription[] = [];
    let after: string | null = null;
    for (;;) {
      const query = new URLSearchParams({ customer: customerId, status: 'all', limit: '100', ...(after !== null && { starting_after: after }) });
      const page: Record<string, unknown> = await this.#call('GET', `/v1/subscriptions?${query.toString()}`);
      const rows = (page['data'] ?? []) as Record<string, unknown>[];
      for (const row of rows) {
        const mapped = STATUS[String(row['status'])] ?? 'incomplete';
        if (mapped === 'canceled') continue;
        const item = (((row['items'] as { data?: Record<string, unknown>[] } | undefined)?.data ?? [])[0] ?? {}) as Record<string, unknown>;
        open.push({ id: String(row['id']), status: mapped, cancelAtPeriodEnd: row['cancel_at_period_end'] === true, currentPeriodEnd: seconds(row['current_period_end']) ?? seconds(item['current_period_end']) });
      }
      const last = rows[rows.length - 1];
      if (page['has_more'] !== true || last === undefined) return open;
      after = String(last['id']);
    }
  }

  async cancelSubscription(subscriptionId: string): Promise<void> {
    const path = `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`;
    let current: Record<string, unknown>;
    try {
      current = await this.#call('GET', path);
    } catch (error) {
      if (error instanceof BillingError && error.httpStatus === 404) return;
      throw error;
    }
    if (current['status'] === 'canceled' || current['status'] === 'incomplete_expired') return;
    await this.#call('DELETE', path);
  }

  async pauseSubscription(input: { subscriptionId: string; resumesAt: Date | null; restartBilling?: boolean }): Promise<void> {
    // « void » : aucune facture pendant la pause ; Stripe reprend seul à resumes_at.
    await this.#call('POST', `/v1/subscriptions/${encodeURIComponent(input.subscriptionId)}`, {
      pause_collection: input.resumesAt === null ? '' : { behavior: 'void', resumes_at: Math.floor(input.resumesAt.getTime() / 1000) },
      ...(input.resumesAt === null && input.restartBilling === true && { billing_cycle_anchor: 'now', proration_behavior: 'none' }),
    });
  }

  async grantFreeMonth(input: { subscriptionId: string; reference: string }): Promise<string> {
    const path = `/v1/subscriptions/${encodeURIComponent(input.subscriptionId)}`;
    const subscription = await this.#call('GET', `${path}?expand[]=discounts`);
    const item = ((subscription['items'] as { data?: Record<string, unknown>[] } | undefined)?.data ?? [])[0];
    const price = (item?.['price'] ?? {}) as Record<string, unknown>;
    const unit = price['unit_amount'];
    if (item === undefined || typeof unit !== 'number') throw new BillingError('Abonnement Stripe sans prix unitaire : mois offert à créditer à la main.');
    const interval = (price['recurring'] as { interval?: string } | undefined)?.interval;
    const amount = Math.round((unit * Number(item['quantity'] ?? 1)) / (interval === 'year' ? 12 : 1));
    // Remise avant taxes : la TVA suit, le client ne paie rien de ce mois-là.
    const coupon = await this.#call(
      'POST',
      '/v1/coupons',
      { amount_off: amount, currency: String(price['currency'] ?? 'eur'), duration: 'once', max_redemptions: 1, name: 'Parrainage : un mois offert', metadata: { reference: input.reference } },
      `${input.reference}-coupon`,
    );
    const couponId = String(coupon['id']);
    const discounts = ((subscription['discounts'] ?? []) as (string | Record<string, unknown>)[]).map((d) => (typeof d === 'string' ? { id: d, coupon: null } : { id: String(d['id']), coupon: couponOf(d) }));
    if (discounts.some((d) => d.coupon === couponId)) return couponId;
    await this.#call('POST', path, { discounts: [...discounts.map((d) => ({ discount: d.id })), { coupon: couponId }], proration_behavior: 'none' }, `${input.reference}-remise`);
    return couponId;
  }
}

/** Coupon d'une remise Stripe, selon la version de l'API (source.coupon ou coupon). */
function couponOf(discount: Record<string, unknown>): string | null {
  const source = discount['source'] as { coupon?: unknown } | undefined;
  const coupon = source?.coupon ?? discount['coupon'];
  if (typeof coupon === 'string') return coupon;
  if (typeof coupon === 'object' && coupon !== null && typeof (coupon as { id?: unknown }).id === 'string') return (coupon as { id: string }).id;
  return null;
}

/**
 * Contrôle d'un prix Stripe face au prix affiché : actif, en euros, hors taxes, même montant
 * et même périodicité. Renvoie le problème en clair, ou null si tout concorde.
 */
export function stripePriceProblem(expected: { readonly cents: number | null; readonly interval: 'month' | 'year' | null }, price: Readonly<Record<string, unknown>>): string | null {
  if (price['active'] !== true) return 'inactif chez Stripe';
  if (price['tax_behavior'] !== 'exclusive') return 'régler le comportement fiscal sur « hors taxes » (exclusive)';
  if (price['currency'] !== 'eur') return `devise ${String(price['currency'])} au lieu de l’euro`;
  if (expected.cents === null) return 'aucun prix affiché en face de cet identifiant';
  if (price['unit_amount'] !== expected.cents) return `montant Stripe ${String(price['unit_amount'])} centimes, prix affiché ${expected.cents} centimes`;
  const interval = (price['recurring'] as { interval?: string } | null | undefined)?.interval ?? null;
  if (interval !== expected.interval) return `périodicité Stripe ${interval ?? 'paiement unique'}, attendue ${expected.interval ?? 'paiement unique'}`;
  return null;
}

/** Vérifie la signature d'un événement Stripe (en-tête Stripe-Signature) ; lève BillingError sinon. */
export function verifyStripeSignature(payload: string, header: string | null, secret: string, now: Date, toleranceSeconds = 300): void {
  if (header === null) throw new BillingError('Signature absente.');
  const parts = header.split(',').map((p) => p.split('=') as [string, string]);
  const timestamp = Number(parts.find(([k]) => k === 't')?.[1]);
  const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!Number.isFinite(timestamp) || signatures.length === 0) throw new BillingError('Signature illisible.');
  if (Math.abs(now.getTime() / 1000 - timestamp) > toleranceSeconds) throw new BillingError('Signature trop ancienne.');
  const expected = createHmac('sha256', secret).update(`${timestamp}.${payload}`, 'utf8').digest('hex');
  const ok = signatures.some((s) => s.length === expected.length && timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
  if (!ok) throw new BillingError('Signature invalide.');
}

const STATUS: Record<string, 'incomplete' | 'active' | 'past_due' | 'unpaid' | 'canceled'> = {
  trialing: 'active',
  active: 'active',
  incomplete: 'incomplete',
  incomplete_expired: 'canceled',
  past_due: 'past_due',
  unpaid: 'unpaid',
  canceled: 'canceled',
  paused: 'unpaid',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Identifiant interne lu dans les métadonnées : ignoré s'il n'a pas la forme attendue. */
const uuidOrNull = (value: unknown): string | null => (typeof value === 'string' && UUID.test(value) ? value : null);

const seconds = (value: unknown): Date | null => (typeof value === 'number' ? new Date(value * 1000) : null);

/** Traduit un événement Stripe (déjà vérifié) en événement interne. */
export function parseStripeEvent(event: Record<string, unknown>): BillingEvent {
  const eventId = String(event['id'] ?? '');
  const type = String(event['type'] ?? '');
  const object = ((event['data'] as { object?: Record<string, unknown> } | undefined)?.object ?? {}) as Record<string, unknown>;
  const metadata = (object['metadata'] ?? {}) as Record<string, string>;
  const occurredAt = seconds(event['created']);
  if (type === 'customer.subscription.created' || type === 'customer.subscription.updated' || type === 'customer.subscription.deleted') {
    const item = (((object['items'] as { data?: Record<string, unknown>[] } | undefined)?.data ?? [])[0] ?? {}) as Record<string, unknown>;
    const price = (item['price'] ?? {}) as Record<string, unknown>;
    // Selon la version de l'API, la période est sur l'abonnement ou sur sa ligne.
    const periodStart = seconds(object['current_period_start']) ?? seconds(item['current_period_start']);
    const periodEnd = seconds(object['current_period_end']) ?? seconds(item['current_period_end']);
    if (periodStart === null || periodEnd === null) return { kind: 'ignored', eventId, type };
    return {
      kind: 'subscription',
      eventId,
      orgId: uuidOrNull(metadata['org_id']),
      customerId: String(object['customer'] ?? ''),
      subscriptionId: String(object['id'] ?? ''),
      priceId: String(price['id'] ?? ''),
      quantity: typeof item['quantity'] === 'number' ? item['quantity'] : 1,
      status: type === 'customer.subscription.deleted' ? 'canceled' : (STATUS[String(object['status'])] ?? 'incomplete'),
      interval: (price['recurring'] as { interval?: string } | undefined)?.interval === 'year' ? 'year' : 'month',
      periodStart,
      periodEnd,
      cancelAtPeriodEnd: object['cancel_at_period_end'] === true,
      ...(occurredAt !== null && { occurredAt }),
    };
  }
  const invoiceSubscription = (): string | null => {
    const direct = object['subscription'];
    if (typeof direct === 'string') return direct;
    const parent = (object['parent'] as { subscription_details?: { subscription?: string } } | undefined)?.subscription_details?.subscription;
    return typeof parent === 'string' ? parent : null;
  };
  if (type === 'invoice.payment_failed' || type === 'invoice.paid') {
    const subscriptionId = invoiceSubscription();
    if (subscriptionId === null) return { kind: 'ignored', eventId, type };
    const customer = object['customer'];
    const customerId = typeof customer === 'string' ? customer : typeof (customer as { id?: unknown } | null)?.id === 'string' ? (customer as { id: string }).id : null;
    return type === 'invoice.paid' ? { kind: 'payment_succeeded', eventId, subscriptionId, ...(customerId !== null && { customerId }) } : { kind: 'payment_failed', eventId, subscriptionId };
  }
  const packWorkspace = uuidOrNull(metadata['workspace_id']);
  if (type === 'checkout.session.completed' && object['mode'] === 'payment' && object['payment_status'] !== 'unpaid' && packWorkspace !== null && metadata['offer_key']) {
    return { kind: 'pack_paid', eventId, workspaceId: packWorkspace, offerKey: metadata['offer_key'], userId: uuidOrNull(metadata['user_id']), ref: String(object['id'] ?? eventId) };
  }
  return { kind: 'ignored', eventId, type };
}

/**
 * Paiement simulé (BILLING_MODE=fake) : la page de paiement est une page de l'application
 * qui applique directement les événements (paiement réussi). Jamais en production.
 */
export class FakeBilling implements BillingProvider {
  readonly name = 'simulation';
  readonly #appUrl: string;
  readonly quantities = new Map<string, number>();
  /** Adresse de chaque client simulé, après mise à jour. */
  readonly emails = new Map<string, string>();
  /** Abonnements annulés, dans l'ordre. */
  readonly canceled: string[] = [];
  /** Abonnements ouverts simulés, par client (vide par défaut : la base fait foi en mode simulé). */
  readonly open = new Map<string, ProviderSubscription[]>();

  constructor(appUrl: string) {
    this.#appUrl = appUrl.replace(/\/$/, '');
  }

  async createCustomer(input: { orgId: string }): Promise<string> {
    return `cus_sim_${input.orgId.replace(/-/g, '').slice(0, 14)}`;
  }

  async updateCustomerEmail(input: { customerId: string; email: string }): Promise<void> {
    this.emails.set(input.customerId, input.email);
  }

  async createCheckout(request: CheckoutRequest): Promise<{ url: string }> {
    const params = new URLSearchParams({ mode: request.mode, client: request.customerId, prix: request.priceId, quantite: String(request.quantity), retour: request.successUrl, ...request.metadata });
    return { url: `${this.#appUrl}/abonnement/simulation?${params.toString()}` };
  }

  async createPortal(input: { customerId: string; returnUrl: string }): Promise<{ url: string }> {
    const params = new URLSearchParams({ mode: 'portail', client: input.customerId, retour: input.returnUrl });
    return { url: `${this.#appUrl}/abonnement/simulation?${params.toString()}` };
  }

  async updateQuantity(input: { subscriptionId: string; quantity: number }): Promise<void> {
    this.quantities.set(input.subscriptionId, input.quantity);
  }

  readonly pauses = new Map<string, Date | null>();

  /** Abonnements dont la reprise a ouvert une nouvelle période facturée tout de suite. */
  readonly billingRestarts: string[] = [];

  async pauseSubscription(input: { subscriptionId: string; resumesAt: Date | null; restartBilling?: boolean }): Promise<void> {
    this.pauses.set(input.subscriptionId, input.resumesAt);
    if (input.restartBilling === true) this.billingRestarts.push(input.subscriptionId);
  }

  async openSubscriptions(customerId: string): Promise<readonly ProviderSubscription[]> {
    return (this.open.get(customerId) ?? []).filter((s) => !this.canceled.includes(s.id));
  }

  async cancelSubscription(subscriptionId: string): Promise<void> {
    if (!this.canceled.includes(subscriptionId)) this.canceled.push(subscriptionId);
  }

  /** Mois offerts (M15), par référence : l'abonnement concerné. */
  readonly freeMonths = new Map<string, string>();

  async grantFreeMonth(input: { subscriptionId: string; reference: string }): Promise<string> {
    this.freeMonths.set(input.reference, input.subscriptionId);
    return `coupon_sim_${input.reference.slice(0, 24)}`;
  }
}

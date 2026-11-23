/**
 * Réglage de l'offre depuis le back-office : prix affichés et identifiants des prix Stripe des
 * formules et des packs. Aucun prix n'est écrit dans le code : une offre sans prix reste
 * « Bientôt disponible », et la personne peut demander à être recontactée.
 */
import { type Database, asSystem, asUser } from '@posts-auto/db';
import { workspaceRole } from '../access.ts';
import { requirePlatformAdmin } from '../admin/platform.ts';
import { NotFoundError, RefusedError } from '../errors.ts';
import { loadLegalIdentity } from '../site/legal.ts';
import { type DemoNotifier, createDemoRequest } from '../site/site.ts';

const STRIPE_PRICE = /^price_[A-Za-z0-9_]{1,250}$/;
const MAX_PRICE_CENTS = 10_000_000;

/** « 49 », « 49,90 » ou « 49.90 » en centimes ; vide : pas de prix. */
export function parsePriceCents(raw: string): number | null {
  const value = raw.trim().replace(/\s/g, '').replace('€', '').replace(',', '.');
  if (value === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(value)) throw new RefusedError('prix_invalide', 'Prix invalide : indiquez un montant en euros, par exemple 49 ou 49,90.');
  const cents = Math.round(Number(value) * 100);
  if (cents <= 0 || cents > MAX_PRICE_CENTS) throw new RefusedError('prix_invalide', 'Prix invalide : le montant doit être positif.');
  return cents;
}

function parseStripePrice(raw: string): string | null {
  const value = raw.trim();
  if (value === '') return null;
  if (!STRIPE_PRICE.test(value)) throw new RefusedError('identifiant_stripe_invalide', 'Identifiant Stripe invalide : il commence par « price_ ».');
  return value;
}

/** Un identifiant Stripe sans montant affiché vendrait à un prix que le client ne voit pas. */
function requireDisplayedPrice(stripeId: string | null, cents: number | null): void {
  if (stripeId !== null && cents === null) throw new RefusedError('prix_manquant', 'Indiquez le prix affiché qui correspond à cet identifiant Stripe.');
}

async function requireUniqueStripePrices(db: Database, ids: readonly (string | null)[], self: { readonly plan?: string; readonly pack?: string }): Promise<void> {
  const wanted = ids.filter((id): id is string => id !== null);
  if (new Set(wanted).size !== wanted.length) throw new RefusedError('identifiant_stripe_double', 'Le prix mensuel et le prix annuel doivent avoir deux identifiants Stripe différents.');
  if (wanted.length === 0) return;
  const [plans, packs] = await asSystem(db, (trx) =>
    Promise.all([trx.selectFrom('plans').select(['key', 'stripe_price_monthly', 'stripe_price_yearly']).execute(), trx.selectFrom('quota_pack_offers').select(['key', 'stripe_price']).execute()]),
  );
  const taken = new Set([
    ...plans.filter((p) => p.key !== self.plan).flatMap((p) => [p.stripe_price_monthly, p.stripe_price_yearly]),
    ...packs.filter((p) => p.key !== self.pack).map((p) => p.stripe_price),
  ]);
  if (wanted.some((id) => taken.has(id))) throw new RefusedError('identifiant_stripe_double', 'Cet identifiant Stripe est déjà utilisé par une autre offre.');
}

export async function offerSettings(db: Database, adminId: string) {
  await requirePlatformAdmin(db, adminId);
  return asSystem(db, async (trx) => ({
    plans: await trx
      .selectFrom('plans')
      .select(['key', 'name', 'posts_per_account as postsPerAccount', 'max_workspaces as maxWorkspaces', 'features', 'price_monthly_cents as priceMonthlyCents', 'price_yearly_cents as priceYearlyCents', 'stripe_price_monthly as stripeMonthly', 'stripe_price_yearly as stripeYearly'])
      .where('active', '=', true)
      .orderBy('position')
      .execute(),
    packs: await trx.selectFrom('quota_pack_offers').select(['key', 'name', 'posts', 'images', 'price_cents as priceCents', 'stripe_price as stripePrice']).where('active', '=', true).orderBy('key').execute(),
  }));
}

export async function updatePlanOffer(
  db: Database,
  adminId: string,
  key: string,
  input: { readonly priceMonthly: string; readonly priceYearly: string; readonly stripeMonthly: string; readonly stripeYearly: string },
  now: Date,
): Promise<void> {
  await requirePlatformAdmin(db, adminId);
  const priceMonthly = parsePriceCents(input.priceMonthly);
  const priceYearly = parsePriceCents(input.priceYearly);
  const stripeMonthly = parseStripePrice(input.stripeMonthly);
  const stripeYearly = parseStripePrice(input.stripeYearly);
  requireDisplayedPrice(stripeMonthly, priceMonthly);
  requireDisplayedPrice(stripeYearly, priceYearly);
  await requireUniqueStripePrices(db, [stripeMonthly, stripeYearly], { plan: key });
  const updated = await asSystem(db, (trx) =>
    trx
      .updateTable('plans')
      .set({ price_monthly_cents: priceMonthly, price_yearly_cents: priceYearly, stripe_price_monthly: stripeMonthly, stripe_price_yearly: stripeYearly, updated_at: now })
      .where('key', '=', key)
      .returning('key')
      .executeTakeFirst(),
  );
  if (updated === undefined) throw new RefusedError('formule_inconnue', 'Formule inconnue.');
}

export async function updatePackOffer(db: Database, adminId: string, key: string, input: { readonly price: string; readonly stripePrice: string }): Promise<void> {
  await requirePlatformAdmin(db, adminId);
  const price = parsePriceCents(input.price);
  const stripePrice = parseStripePrice(input.stripePrice);
  requireDisplayedPrice(stripePrice, price);
  await requireUniqueStripePrices(db, [stripePrice], { pack: key });
  const updated = await asSystem(db, (trx) => trx.updateTable('quota_pack_offers').set({ price_cents: price, stripe_price: stripePrice }).where('key', '=', key).returning('key').executeTakeFirst());
  if (updated === undefined) throw new RefusedError('formule_inconnue', 'Pack inconnu.');
}

export interface SaleReadiness {
  /** Au moins une formule achetable et l'identité de l'éditeur complète. */
  readonly ready: boolean;
  readonly sellablePlans: readonly string[];
  /** Ce qu'il reste à renseigner, en clair. */
  readonly missing: readonly string[];
  /** Les textes légaux n'ont pas encore été relus par un juriste. */
  readonly legalReviewPending: boolean;
}

/** Ce qui manque pour vendre : affiché dans le back-office, listé par `verifier-vente`. */
export async function saleReadiness(db: Database): Promise<SaleReadiness> {
  const { plans, packs } = await asSystem(db, async (trx) => ({
    plans: await trx.selectFrom('plans').select(['name', 'price_monthly_cents', 'price_yearly_cents', 'stripe_price_monthly', 'stripe_price_yearly']).where('active', '=', true).orderBy('position').execute(),
    packs: await trx.selectFrom('quota_pack_offers').select(['name', 'price_cents', 'stripe_price']).where('active', '=', true).orderBy('key').execute(),
  }));
  const legal = await loadLegalIdentity(db);
  const missing: string[] = [];
  const sellablePlans: string[] = [];
  for (const plan of plans) {
    if (plan.price_monthly_cents === null) missing.push(`Formule ${plan.name} : prix mensuel`);
    else if (plan.stripe_price_monthly === null) missing.push(`Formule ${plan.name} : identifiant Stripe du prix mensuel`);
    if (plan.price_yearly_cents !== null && plan.stripe_price_yearly === null) missing.push(`Formule ${plan.name} : identifiant Stripe du prix annuel`);
    const monthly = plan.price_monthly_cents !== null && plan.stripe_price_monthly !== null;
    const yearly = plan.price_yearly_cents !== null && plan.stripe_price_yearly !== null;
    if (monthly || yearly) sellablePlans.push(plan.name);
  }
  for (const pack of packs) {
    if (pack.price_cents === null) missing.push(`${pack.name} : prix`);
    else if (pack.stripe_price === null) missing.push(`${pack.name} : identifiant Stripe`);
  }
  missing.push(...legal.missing.map((label) => `Identité de l’éditeur : ${label}`));
  return { ready: sellablePlans.length > 0 && legal.complete, sellablePlans, missing, legalReviewPending: legal.reviewedOn === null };
}

const CONTACT_MESSAGE = 'Souhaite souscrire à une formule depuis la page Abonnement.';

/**
 * Fin d'essai sans offre achetable : la personne demande à être recontactée. La demande
 * rejoint les demandes de démonstration du back-office, une seule fois par jour et par personne.
 */
export async function requestOfferContact(db: Database, notifier: DemoNotifier, userId: string, workspaceId: string, now: Date): Promise<void> {
  const member = await asUser(db, userId, async (trx) => {
    if ((await workspaceRole(trx, userId, workspaceId)) === null) throw new NotFoundError('Espace');
    return trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow();
  });
  const { user, org, recent } = await asSystem(db, async (trx) => {
    const person = await trx.selectFrom('users').select(['email', 'full_name']).where('id', '=', userId).executeTakeFirstOrThrow();
    return {
      user: person,
      org: await trx.selectFrom('organizations').select('name').where('id', '=', member.org_id).executeTakeFirstOrThrow(),
      recent: await trx.selectFrom('demo_requests').select('id').where('email', '=', person.email).where('message', '=', CONTACT_MESSAGE).where('created_at', '>', new Date(now.getTime() - 86_400_000)).executeTakeFirst(),
    };
  });
  if (recent !== undefined) return;
  await createDemoRequest(db, notifier, { fullName: user.full_name ?? user.email, company: org.name, email: user.email, phone: '', accounts: '', message: CONTACT_MESSAGE, website: '' }, now);
}

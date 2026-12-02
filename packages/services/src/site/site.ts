/**
 * Site vitrine (SIT-01 à SIT-03, SIT-08) : formules affichées, simulateur de prix, demandes
 * de démonstration et témoignage client.
 *
 * - Les tarifs viennent des formules en base (prix affichés, décision 0007) : un seul endroit
 *   à tenir à jour.
 * - Demande de démonstration : enregistrée, envoyée par e-mail à l'éditeur (SALES_EMAIL) et,
 *   si DEMO_WEBHOOK_URL est défini, à son CRM (POST JSON). 5 demandes par heure et par
 *   adresse IP ; champ piège contre les robots.
 * - Témoignage (SIT-08) : affiché seulement s'il a été saisi dans le back-office, avec la
 *   date de l'accord écrit du client. Aucun témoignage n'est inventé.
 */
import { type Database, asSystem } from '@posts-auto/db';
import { sql } from 'kysely';
import { requirePlatformAdmin } from '../admin/platform.ts';
import { normalizeEmail } from '../auth/auth.ts';
import { RefusedError } from '../errors.ts';
import { once } from '../guards.ts';
import { ConsoleMailer, type Mailer } from '../mail/mailer.ts';

export interface PublicPlan {
  readonly key: string;
  readonly name: string;
  readonly postsPerAccount: number;
  readonly imagesPerAccount: number | null;
  readonly maxWorkspaces: number | null;
  readonly features: readonly string[];
  readonly priceMonthlyCents: number | null;
  readonly priceYearlyCents: number | null;
}

export async function publicPlans(db: Database): Promise<PublicPlan[]> {
  const rows = await asSystem(db, (trx) => trx.selectFrom('plans').selectAll().where('active', '=', true).orderBy('position').execute());
  return rows.map((p) => ({
    key: p.key,
    name: p.name,
    postsPerAccount: p.posts_per_account,
    imagesPerAccount: p.images_per_account,
    maxWorkspaces: p.max_workspaces,
    features: p.features,
    priceMonthlyCents: p.price_monthly_cents,
    priceYearlyCents: p.price_yearly_cents,
  }));
}

export interface PriceSimulation {
  readonly plan: PublicPlan;
  readonly accounts: number;
  /** Prix mensuel hors taxes ; null si le prix de la formule n'est pas encore fixé. */
  readonly monthlyCents: number | null;
  /** Équivalent mensuel en paiement annuel. */
  readonly yearlyMonthlyCents: number | null;
  /** Palier d'IA : posts rédigés par mois, mutualisés entre les comptes de l'espace. */
  readonly postsPerMonth: number;
}

/** SIT-03 : nombre de profils et de pages → prix mensuel, et posts rédigés inclus. */
export function simulatePrice(plans: readonly PublicPlan[], profiles: number, pages: number): PriceSimulation[] {
  const accounts = Math.max(1, Math.min(SIMULATOR_MAX_ACCOUNTS, Math.floor(profiles) + Math.floor(pages)));
  return plans.map((plan) => ({
    plan,
    accounts,
    monthlyCents: plan.priceMonthlyCents === null ? null : plan.priceMonthlyCents * accounts,
    yearlyMonthlyCents: plan.priceYearlyCents === null ? null : Math.round((plan.priceYearlyCents * accounts) / 12),
    postsPerMonth: plan.postsPerAccount * accounts,
  }));
}

/** Plafond du simulateur : au-delà, un devis. */
export const SIMULATOR_MAX_ACCOUNTS = 500;

export interface SimulatorInput {
  readonly profiles: number;
  readonly pages: number;
  /** « bornes » : saisie ramenée entre 0 et 500 ; « aucun » : le calcul porte sur le minimum d'un compte. */
  readonly notice: 'bornes' | 'aucun' | null;
}

/** Lecture des paramètres du simulateur : une saisie hors bornes est corrigée et signalée. */
export function readSimulatorInput(rawProfiles: unknown, rawPages: unknown, fallback: { readonly profiles: number; readonly pages: number } = { profiles: 3, pages: 1 }): SimulatorInput {
  let adjusted = false;
  const read = (raw: unknown, byDefault: number) => {
    if (typeof raw !== 'string' || raw.trim() === '') return byDefault;
    const n = Number.parseInt(raw, 10);
    if (!Number.isInteger(n)) {
      adjusted = true;
      return byDefault;
    }
    const bounded = Math.min(SIMULATOR_MAX_ACCOUNTS, Math.max(0, n));
    if (bounded !== n) adjusted = true;
    return bounded;
  };
  const profiles = read(rawProfiles, fallback.profiles);
  const pages = read(rawPages, fallback.pages);
  if (profiles + pages > SIMULATOR_MAX_ACCOUNTS) adjusted = true;
  return { profiles, pages, notice: adjusted ? 'bornes' : profiles + pages === 0 ? 'aucun' : null };
}

export const DEMO_REQUESTS_PER_IP_PER_HOUR = 5;

export interface DemoRequestInput {
  readonly fullName: string;
  readonly company: string;
  readonly email: string;
  readonly phone: string;
  readonly accounts: string;
  readonly message: string;
  /** Champ piège, invisible : rempli par les robots seulement. */
  readonly website: string;
  /** Jeton d'envoi du formulaire : un double clic n'enregistre et ne transmet qu'une demande. */
  readonly submission?: string | null;
}

export interface DemoNotifier {
  notify(request: { readonly id: string; readonly fullName: string; readonly company: string; readonly email: string; readonly phone: string | null; readonly accounts: number | null; readonly message: string | null }): Promise<void>;
}

/**
 * SIT-02 : transmission à l'éditeur, par e-mail à SALES_EMAIL (à défaut SUPPORT_EMAIL) et, si
 * DEMO_WEBHOOK_URL est défini, en JSON au CRM, signé par l'en-tête X-Demo-Secret. Sans aucun
 * canal réel, elle échoue : la demande reste « à transmettre » dans le back-office.
 */
export function demoNotifierFromEnv(mailer: Mailer, env: Readonly<Record<string, string | undefined>> = process.env, fetcher: typeof fetch = fetch): DemoNotifier {
  return {
    async notify(request) {
      const to = env['SALES_EMAIL']?.trim() || env['SUPPORT_EMAIL']?.trim();
      const webhook = env['DEMO_WEBHOOK_URL']?.trim();
      if (!webhook && (!to || mailer instanceof ConsoleMailer)) {
        throw new Error('Aucun destinataire : configurer Brevo avec SALES_EMAIL ou SUPPORT_EMAIL, ou DEMO_WEBHOOK_URL.');
      }
      const lines = [
        `Nom : ${request.fullName}`,
        `Entreprise : ${request.company}`,
        `E-mail : ${request.email}`,
        `Téléphone : ${request.phone ?? '—'}`,
        `Comptes LinkedIn : ${request.accounts ?? '—'}`,
        `Message : ${request.message ?? '—'}`,
      ];
      if (to) {
        const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        await mailer.send({
          to: { email: to },
          subject: `Demande de démonstration : ${request.company}`,
          text: lines.join('\n'),
          html: `<p>${lines.map(escape).join('<br>')}</p>`,
          tag: 'demande_demo',
        });
      }
      if (webhook) {
        const secret = env['DEMO_WEBHOOK_SECRET'];
        const response = await fetcher(webhook, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(secret && { 'x-demo-secret': secret }) },
          body: JSON.stringify({ type: 'demande_demo', ...request }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error(`CRM : HTTP ${response.status}`);
      }
    },
  };
}

/** SIT-02 : enregistre la demande, puis la transmet (e-mail, CRM) ; renvoie son identifiant. */
export async function createDemoRequest(db: Database, notifier: DemoNotifier, input: DemoRequestInput, now: Date, ip?: string): Promise<string | null> {
  if (input.website.trim() !== '') return null; // robot : on répond comme si de rien n'était
  const fullName = input.fullName.trim().slice(0, 120);
  const company = input.company.trim().slice(0, 160);
  const email = normalizeEmail(input.email);
  if (fullName === '' || company === '') throw new RefusedError('demo_incomplete', 'Indiquez votre nom et votre entreprise.');
  if (email === null) throw new RefusedError('email_invalide', 'Adresse e-mail invalide.');
  const phone = input.phone.trim().slice(0, 40) || null;
  const parsed = Number.parseInt(input.accounts, 10);
  const accounts = Number.isInteger(parsed) && parsed >= 1 && parsed <= 10_000 ? parsed : null;
  const message = input.message.trim().slice(0, 2000) || null;
  let created = false;
  const id = await asSystem(db, (trx) =>
    once(trx, { id: null, owner: 'public' }, 'demande-demo', input.submission, { fullName, company, email, phone, accounts, message }, now, async () => {
      if (ip !== undefined) {
        const recent = await trx
          .selectFrom('demo_requests')
          .select(sql<number>`count(*)::int`.as('n'))
          .where('requested_ip', '=', ip)
          .where('created_at', '>', new Date(now.getTime() - 3_600_000))
          .executeTakeFirstOrThrow();
        if (recent.n >= DEMO_REQUESTS_PER_IP_PER_HOUR) throw new RefusedError('trop', 'Trop de demandes : réessayez plus tard.');
      }
      const row = await trx
        .insertInto('demo_requests')
        .values({ full_name: fullName, company, email, phone, accounts, message, requested_ip: ip ?? null, created_at: now })
        .returning('id')
        .executeTakeFirstOrThrow();
      created = true;
      return row.id;
    }),
  );
  // Second envoi du même formulaire : la demande existe et a déjà été transmise.
  if (!created) return id === '' ? null : id;
  try {
    await notifier.notify({ id, fullName, company, email, phone, accounts, message });
    await asSystem(db, (trx) => trx.updateTable('demo_requests').set({ forwarded_at: new Date() }).where('id', '=', id).execute());
  } catch (error) {
    // La demande est gardée : l'éditeur la retrouve dans le back-office.
    await asSystem(db, (trx) => trx.updateTable('demo_requests').set({ forward_error: error instanceof Error ? error.message.slice(0, 300) : 'erreur' }).where('id', '=', id).execute());
  }
  return id;
}

/** Demandes de démonstration récentes (back-office). */
export async function listDemoRequests(db: Database, adminId: string) {
  await requirePlatformAdmin(db, adminId);
  return asSystem(db, (trx) =>
    trx
      .selectFrom('demo_requests as d')
      .leftJoin('users as u', 'u.id', 'd.handled_by')
      .select([
        'd.id',
        'd.full_name as fullName',
        'd.company',
        'd.email',
        'd.phone',
        'd.accounts',
        'd.message',
        'd.forwarded_at as forwardedAt',
        'd.forward_error as forwardError',
        'd.created_at as createdAt',
        'd.status',
        'd.note',
        'd.handled_at as handledAt',
        'u.email as handledBy',
      ])
      .orderBy('d.created_at', 'desc')
      .limit(100)
      .execute(),
  );
}

/** Suivi commercial d'une demande de démonstration. */
export const DEMO_STATUSES = { nouvelle: 'Nouvelle', contactee: 'Contactée', demo_faite: 'Démo faite', gagnee: 'Gagnée', perdue: 'Perdue' } as const;
export type DemoStatus = keyof typeof DEMO_STATUSES;

/** Une demande n'est liée à aucun client : la personne et la date sont gardées sur la demande. */
export async function updateDemoRequest(db: Database, adminId: string, id: string, input: { readonly status: string; readonly note: string }, now: Date): Promise<void> {
  await requirePlatformAdmin(db, adminId);
  if (!Object.hasOwn(DEMO_STATUSES, input.status)) throw new RefusedError('statut_demo_invalide', 'Statut inconnu.');
  const note = input.note.trim();
  if (note.length > 1000) throw new RefusedError('note_demo_trop_longue', 'La note fait 1 000 caractères au plus.');
  const updated = await asSystem(db, (trx) =>
    trx.updateTable('demo_requests').set({ status: input.status, note: note === '' ? null : note, handled_by: adminId, handled_at: now }).where('id', '=', id).returning('id').executeTakeFirst(),
  );
  if (updated === undefined) throw new RefusedError('demande_demo_inconnue', 'Demande introuvable.');
}

/** Renvoie à l'éditeur (e-mail, CRM) une demande dont la transmission a échoué. */
export async function retryDemoForward(db: Database, adminId: string, notifier: DemoNotifier, id: string): Promise<void> {
  await requirePlatformAdmin(db, adminId);
  const row = await asSystem(db, (trx) => trx.selectFrom('demo_requests').select(['id', 'full_name', 'company', 'email', 'phone', 'accounts', 'message', 'forwarded_at']).where('id', '=', id).executeTakeFirst());
  if (row === undefined) throw new RefusedError('demande_demo_inconnue', 'Demande introuvable.');
  if (row.forwarded_at !== null) throw new RefusedError('demande_deja_transmise', 'Cette demande a déjà été transmise.');
  try {
    await notifier.notify({ id: row.id, fullName: row.full_name, company: row.company, email: row.email, phone: row.phone, accounts: row.accounts, message: row.message });
  } catch (error) {
    await asSystem(db, (trx) => trx.updateTable('demo_requests').set({ forward_error: error instanceof Error ? error.message.slice(0, 300) : 'erreur' }).where('id', '=', id).execute());
    throw new RefusedError('transmission_demo_echouee', 'La transmission a de nouveau échoué.');
  }
  await asSystem(db, (trx) => trx.updateTable('demo_requests').set({ forwarded_at: new Date(), forward_error: null }).where('id', '=', id).execute());
}

export interface Testimonial {
  readonly quote: string;
  readonly author: string;
  readonly role: string;
  readonly company: string;
  /** Date de l'accord écrit du client (SIT-08). */
  readonly consentOn: string;
}

const TESTIMONIAL_KEY = 'site_testimonial';

export async function siteTestimonial(db: Database): Promise<Testimonial | null> {
  const row = await asSystem(db, (trx) => trx.selectFrom('platform_settings').select('value').where('key', '=', TESTIMONIAL_KEY).executeTakeFirst());
  const value = row?.value as Partial<Testimonial> | null | undefined;
  if (!value || typeof value.quote !== 'string' || typeof value.author !== 'string' || typeof value.consentOn !== 'string') return null;
  return { quote: value.quote, author: value.author, role: value.role ?? '', company: value.company ?? '', consentOn: value.consentOn };
}

/** Saisie du témoignage dans le back-office ; un texte vide le retire. */
export async function saveSiteTestimonial(db: Database, adminId: string, input: Testimonial, now: Date): Promise<void> {
  await requirePlatformAdmin(db, adminId);
  const quote = input.quote.trim();
  if (quote === '') {
    await asSystem(db, (trx) => trx.deleteFrom('platform_settings').where('key', '=', TESTIMONIAL_KEY).execute());
    return;
  }
  if (input.author.trim() === '' || !/^\d{4}-\d{2}-\d{2}$/.test(input.consentOn)) throw new RefusedError('temoignage_incomplet', 'Indiquez l’auteur et la date de l’accord écrit du client.');
  const value = JSON.stringify({ quote: quote.slice(0, 600), author: input.author.trim().slice(0, 120), role: input.role.trim().slice(0, 120), company: input.company.trim().slice(0, 120), consentOn: input.consentOn });
  await asSystem(db, (trx) =>
    trx
      .insertInto('platform_settings')
      .values({ key: TESTIMONIAL_KEY, value, updated_at: now, updated_by: adminId })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value, updated_at: now, updated_by: adminId }))
      .execute(),
  );
}

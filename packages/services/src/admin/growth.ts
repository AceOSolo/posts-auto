/**
 * Mesure de la croissance (chantier M8, docs/cadrage/02-ce-qui-manque.md) : entonnoir
 * d'activation par semaine d'inscription, conversion des essais, organisations à risque.
 *
 * Aucun traceur ni nouvel enregistrement : tout est calculé à partir de ce que le service garde
 * déjà pour fonctionner (organisation, ligne éditoriale, comptes, décisions, publications,
 * abonnement). Les comptes déjà inscrits sont donc mesurés, et rien de nouveau n'est collecté.
 *
 * Moment « aha » retenu (décision D8 proposée) : 3 posts publiés dans les 14 jours qui suivent
 * l'inscription. Les organisations pilotes, créées à la main sans essai, ne comptent pas.
 */
import { type Database, asSystem } from '@posts-auto/db';
import { sql } from 'kysely';
import { type CancellationReason, cancellationReasonCounts } from '../billing/subscriptions.ts';
import { requirePlatformAdmin } from './platform.ts';

/** Activation : posts publiés dans les premiers jours. */
export const ACTIVATION_POSTS = 3;
export const ACTIVATION_DAYS = 14;
/** Organisation à risque : rien publié depuis ce délai. */
export const RISK_SILENT_DAYS = 14;

export const FUNNEL_STEPS = ['inscrits', 'ligne', 'connecte', 'valide', 'publie', 'active', 'equipe', 'abonne'] as const;
export type FunnelStep = (typeof FUNNEL_STEPS)[number];

export const FUNNEL_LABELS: Readonly<Record<FunnelStep, string>> = {
  inscrits: 'Inscrits',
  ligne: 'Ligne éditoriale enregistrée',
  connecte: 'LinkedIn connecté',
  valide: 'Premier post validé',
  publie: 'Premier post publié',
  active: `${ACTIVATION_POSTS} posts publiés en ${ACTIVATION_DAYS} jours`,
  equipe: 'Un collègue ajouté',
  abonne: 'Abonnés',
};

/** M16 : d'où vient une organisation inscrite (lien d'un outil gratuit, parrainage, le reste). */
export const SIGNUP_ORIGINS = ['exemple', 'testeur', 'parrainage', 'autre'] as const;
export type SignupOrigin = (typeof SIGNUP_ORIGINS)[number];

export const SIGNUP_ORIGIN_LABELS: Readonly<Record<SignupOrigin, string>> = {
  exemple: 'Outil « Exemple de post LinkedIn »',
  testeur: 'Outil « Testeur de post LinkedIn »',
  parrainage: 'Parrainage',
  autre: 'Site, démonstration ou accès direct',
};

export interface OriginRow {
  readonly origin: SignupOrigin;
  readonly signups: number;
  readonly connected: number;
  readonly active: number;
  readonly subscribed: number;
}

/** Jalons d'une organisation, lus dans les données du service. */
export interface OrgMilestones {
  readonly orgId: string;
  readonly name: string;
  readonly signedUpAt: Date;
  /** M16 : origine de l'inscription ; absente, l'organisation compte dans « autre ». */
  readonly origin?: SignupOrigin;
  readonly trialEndsAt: Date | null;
  readonly lineAt: Date | null;
  readonly connectedAt: Date | null;
  readonly validatedAt: Date | null;
  readonly publishedAt: Date | null;
  readonly publishedInWindow: number;
  readonly members: number;
  readonly subscribed: boolean;
  // Santé (organisations en cours).
  readonly publishedLast14Days: number;
  readonly overdueToValidate: number;
  readonly expiredAccounts: number;
  readonly pastDue: boolean;
  readonly lastActivityAt: Date | null;
}

export interface Cohort {
  /** Lundi de la semaine d'inscription (AAAA-MM-JJ, UTC). */
  readonly week: string;
  readonly counts: Readonly<Record<FunnelStep, number>>;
  /** Heures médianes entre l'inscription et le premier post publié ; null sans publication. */
  readonly medianHoursToFirstPost: number | null;
}

export type Health = 'bonne' | 'a_surveiller' | 'a_risque';

export interface OrgHealth {
  readonly orgId: string;
  readonly name: string;
  readonly health: Health;
  readonly reasons: readonly string[];
}

export interface GrowthReport {
  readonly cohorts: readonly Cohort[];
  readonly total: Readonly<Record<FunnelStep, number>>;
  readonly medianHoursToFirstPost: number | null;
  /** Essais terminés, et part de ceux devenus abonnés. */
  readonly trialsEnded: number;
  readonly trialConversion: number | null;
  readonly health: readonly OrgHealth[];
  /** M16 : inscrits par origine, avec leur suite (LinkedIn connecté, activés, abonnés). */
  readonly origins: readonly OriginRow[];
  /** M13 : motifs donnés avant une résiliation, sur la même période. */
  readonly cancellations?: readonly { readonly reason: CancellationReason; readonly count: number; readonly comments: readonly string[] }[];
}

function reached(org: OrgMilestones): Record<FunnelStep, boolean> {
  return {
    inscrits: true,
    ligne: org.lineAt !== null,
    connecte: org.connectedAt !== null,
    valide: org.validatedAt !== null,
    publie: org.publishedAt !== null,
    active: org.publishedInWindow >= ACTIVATION_POSTS,
    equipe: org.members > 1,
    abonne: org.subscribed,
  };
}

function mondayOf(date: Date): string {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[middle] as number) : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

const hoursToFirstPost = (org: OrgMilestones) => (org.publishedAt === null ? null : (org.publishedAt.getTime() - org.signedUpAt.getTime()) / 3_600_000);

function countSteps(orgs: readonly OrgMilestones[]): Record<FunnelStep, number> {
  const counts = Object.fromEntries(FUNNEL_STEPS.map((s) => [s, 0])) as Record<FunnelStep, number>;
  for (const org of orgs) {
    const steps = reached(org);
    for (const step of FUNNEL_STEPS) if (steps[step]) counts[step] += 1;
  }
  return counts;
}

/** Santé d'une organisation : ce qui laisse craindre une résiliation, du plus grave au moins grave. */
export function healthOf(org: OrgMilestones, now: Date): OrgHealth {
  const risks: string[] = [];
  const watch: string[] = [];
  if (org.pastDue) risks.push('Paiement en échec');
  if (org.connectedAt !== null && org.publishedLast14Days === 0) risks.push(`Rien publié depuis ${RISK_SILENT_DAYS} jours`);
  if (org.expiredAccounts > 0) risks.push(`${org.expiredAccounts} connexion${org.expiredAccounts > 1 ? 's' : ''} LinkedIn à refaire`);
  if (org.overdueToValidate > 0) watch.push(`${org.overdueToValidate} post${org.overdueToValidate > 1 ? 's' : ''} à valider en retard`);
  if (org.lastActivityAt === null || now.getTime() - org.lastActivityAt.getTime() > RISK_SILENT_DAYS * 86_400_000) watch.push(`Aucune visite dans l’application depuis ${RISK_SILENT_DAYS} jours`);
  if (org.connectedAt === null) watch.push('LinkedIn pas encore connecté');
  return { orgId: org.orgId, name: org.name, health: risks.length > 0 ? 'a_risque' : watch.length > 0 ? 'a_surveiller' : 'bonne', reasons: [...risks, ...watch] };
}

/** Rapport à partir des jalons : cohortes par semaine (les plus récentes d'abord), conversion, santé. */
export function summarizeGrowth(orgs: readonly OrgMilestones[], now: Date): GrowthReport {
  const byWeek = new Map<string, OrgMilestones[]>();
  for (const org of orgs) {
    const week = mondayOf(org.signedUpAt);
    byWeek.set(week, [...(byWeek.get(week) ?? []), org]);
  }
  const cohorts = [...byWeek.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([week, members]) => ({ week, counts: countSteps(members), medianHoursToFirstPost: median(members.map(hoursToFirstPost).filter((h): h is number => h !== null)) }));
  const ended = orgs.filter((o) => o.trialEndsAt !== null && o.trialEndsAt.getTime() <= now.getTime());
  const order: Record<Health, number> = { a_risque: 0, a_surveiller: 1, bonne: 2 };
  return {
    cohorts,
    total: countSteps(orgs),
    medianHoursToFirstPost: median(orgs.map(hoursToFirstPost).filter((h): h is number => h !== null)),
    trialsEnded: ended.length,
    trialConversion: ended.length === 0 ? null : ended.filter((o) => o.subscribed).length / ended.length,
    origins: SIGNUP_ORIGINS.map((origin) => {
      const members = orgs.filter((o) => (o.origin ?? 'autre') === origin);
      const counts = countSteps(members);
      return { origin, signups: counts.inscrits, connected: counts.connecte, active: counts.active, subscribed: counts.abonne };
    }),
    health: orgs
      .map((o) => healthOf(o, now))
      .sort((a, b) => order[a.health] - order[b.health] || a.name.localeCompare(b.name, 'fr')),
  };
}

/** Jalons de toutes les organisations inscrites en libre-service depuis `since`. */
export async function loadMilestones(db: Database, since: Date, now: Date): Promise<OrgMilestones[]> {
  const recent = new Date(now.getTime() - RISK_SILENT_DAYS * 86_400_000);
  const rows = await asSystem(db, (trx) =>
    trx
      .selectFrom('organizations as o')
      .leftJoin('subscriptions as s', 's.org_id', 'o.id')
      .select([
        'o.id',
        'o.name',
        'o.created_at',
        'o.trial_ends_at',
        'o.signup_source',
        sql<boolean>`exists (select 1 from referrals r where r.referred_org_id = o.id)`.as('referred'),
        's.status as sub_status',
        sql<Date | null>`(select min(l.created_at) from editorial_lines l join workspaces w on w.id = l.workspace_id where w.org_id = o.id and l.created_by is not null)`.as('line_at'),
        sql<Date | null>`(select min(a.created_at) from social_accounts a join workspaces w on w.id = a.workspace_id where w.org_id = o.id)`.as('connected_at'),
        sql<Date | null>`(select min(h.at) from post_status_history h join workspaces w on w.id = h.workspace_id where w.org_id = o.id and h.to_status = 'valide' and h.actor_kind = 'user')`.as('validated_at'),
        sql<Date | null>`(select min(p.published_at) from posts p join workspaces w on w.id = p.workspace_id where w.org_id = o.id and p.status = 'publie')`.as('published_at'),
        sql<number>`(select count(*)::int from posts p join workspaces w on w.id = p.workspace_id where w.org_id = o.id and p.status = 'publie' and p.published_at < o.created_at + make_interval(days => ${ACTIVATION_DAYS}))`.as('published_window'),
        sql<number>`(select count(distinct u.user_id)::int from (select m.user_id from workspace_members m join workspaces w on w.id = m.workspace_id where w.org_id = o.id union select om.user_id from org_members om where om.org_id = o.id) u)`.as('members'),
        sql<number>`(select count(*)::int from posts p join workspaces w on w.id = p.workspace_id where w.org_id = o.id and p.status = 'publie' and p.published_at >= ${recent})`.as('published_recent'),
        sql<number>`(select count(*)::int from posts p join workspaces w on w.id = p.workspace_id where w.org_id = o.id and p.status = 'a_valider' and p.scheduled_at < ${now})`.as('overdue'),
        sql<number>`(select count(*)::int from social_accounts a join workspaces w on w.id = a.workspace_id where w.org_id = o.id and a.status = 'expired')`.as('expired'),
        sql<Date | null>`greatest(
          (select max(se.last_seen_at) from sessions se where se.support_admin_id is null and se.user_id in (
            select m.user_id from workspace_members m join workspaces w on w.id = m.workspace_id where w.org_id = o.id
            union select om.user_id from org_members om where om.org_id = o.id)),
          (select max(a.at) from audit_log a where a.org_id = o.id and a.actor_kind = 'user'))`.as('last_activity'),
      ])
      // Pilotes (sans essai) exclus : ils ne sont pas passés par l'inscription.
      .where('o.trial_ends_at', 'is not', null)
      .where('o.created_at', '>=', since)
      .execute(),
  );
  return rows.map((r) => ({
    orgId: r.id,
    name: r.name,
    signedUpAt: r.created_at,
    origin: r.signup_source === 'exemple' || r.signup_source === 'testeur' ? r.signup_source : r.referred ? 'parrainage' : 'autre',
    trialEndsAt: r.trial_ends_at,
    lineAt: r.line_at,
    connectedAt: r.connected_at,
    validatedAt: r.validated_at,
    publishedAt: r.published_at,
    publishedInWindow: r.published_window,
    members: r.members,
    subscribed: r.sub_status === 'active' || r.sub_status === 'past_due' || r.sub_status === 'canceled',
    publishedLast14Days: r.published_recent,
    overdueToValidate: r.overdue,
    expiredAccounts: r.expired,
    pastDue: r.sub_status === 'past_due' || r.sub_status === 'unpaid',
    lastActivityAt: r.last_activity,
  }));
}

/** Back-office, page « Croissance » : les 12 dernières semaines d'inscription par défaut. */
export async function growthReport(db: Database, adminId: string, now: Date, weeks = 12): Promise<GrowthReport> {
  await requirePlatformAdmin(db, adminId);
  const since = new Date(now.getTime() - weeks * 7 * 86_400_000);
  return { ...summarizeGrowth(await loadMilestones(db, since, now), now), cancellations: await cancellationReasonCounts(db, since) };
}

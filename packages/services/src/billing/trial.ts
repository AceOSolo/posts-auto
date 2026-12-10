/**
 * Essai gratuit (ONB-06) : 14 jours, sans carte bancaire, au plus 3 comptes LinkedIn et 10
 * posts rédigés par l'IA ; la publication réelle est autorisée.
 *
 * Une organisation est en essai tant qu'elle a une date de fin d'essai et pas encore
 * d'abonnement en cours (billing/subscriptions.ts). Les organisations créées à la main
 * (Secutop) n'ont pas de date de fin d'essai : aucune limite.
 *
 * - Un 4e compte, ou tout nouveau compte après la fin de l'essai, est refusé.
 * - La rédaction s'arrête à 10 posts (premières rédactions comptées dans le quota, RÈG-19 ;
 *   les reprises et les retouches ne comptent pas) et à la fin de l'essai.
 * - Les posts déjà validés partent toujours : couper la publication relève des impayés
 *   (FAC-06), pas de l'essai.
 */
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { sql } from 'kysely';
import { canManageContent, workspaceRole } from '../access.ts';
import { NotFoundError } from '../errors.ts';
import { parseStarterSamples } from '../onboarding/starter-sample-data.ts';
import { orgRecipients } from '../rgpd/closure.ts';

export const TRIAL_MAX_ACCOUNTS = 3;
export const TRIAL_MAX_POSTS = 10;

export interface TrialState {
  readonly orgId: string;
  readonly onTrial: boolean;
  readonly endsAt: Date | null;
  readonly expired: boolean;
  /** Jours restants, arrondis au jour supérieur (0 si terminé). */
  readonly daysLeft: number;
  readonly accounts: number;
  readonly posts: number;
  /** A eu un abonnement, aujourd'hui terminé : ce n'est plus un essai. */
  readonly subscriptionEnded: boolean;
}

export async function trialStateForOrg(trx: Tx, orgId: string, now: Date): Promise<TrialState> {
  const org = await trx.selectFrom('organizations').select(['trial_ends_at']).where('id', '=', orgId).executeTakeFirstOrThrow();
  // En essai tant qu'aucun abonnement n'a pris le relais (un client Stripe seul ne suffit pas :
  // le paiement a pu être abandonné). Un abonnement résilié ne redonne pas l'essai.
  const subscribed = await trx.selectFrom('subscriptions').select('status').where('org_id', '=', orgId).where('status', 'in', ['active', 'past_due', 'unpaid', 'canceled']).executeTakeFirst();
  const onTrial = org.trial_ends_at !== null && subscribed === undefined;
  const accounts = await trx
    .selectFrom('social_accounts as a')
    .innerJoin('workspaces as w', 'w.id', 'a.workspace_id')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('w.org_id', '=', orgId)
    .where('a.status', '<>', 'revoked')
    .executeTakeFirstOrThrow();
  const posts = await trx
    .selectFrom('ai_usage as u')
    .innerJoin('workspaces as w', 'w.id', 'u.workspace_id')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('w.org_id', '=', orgId)
    .where('u.kind', '=', 'text')
    .where('u.counted_in_quota', '=', true)
    .executeTakeFirstOrThrow();
  const endsAt = org.trial_ends_at;
  const expired = onTrial && endsAt !== null && now.getTime() >= endsAt.getTime();
  return {
    orgId,
    onTrial,
    endsAt,
    expired,
    daysLeft: onTrial && endsAt !== null && !expired ? Math.ceil((endsAt.getTime() - now.getTime()) / 86_400_000) : 0,
    accounts: accounts.n,
    posts: posts.n,
    subscriptionEnded: subscribed?.status === 'canceled',
  };
}

export async function trialStateForWorkspace(trx: Tx, workspaceId: string, now: Date): Promise<TrialState> {
  const workspace = await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow();
  return trialStateForOrg(trx, workspace.org_id, now);
}

/** Posts que l'IA peut encore rédiger ; null : pas de limite (organisation hors essai). */
export function remainingTrialPosts(state: TrialState): number | null {
  if (!state.onTrial) return null;
  if (state.expired) return 0;
  return Math.max(0, TRIAL_MAX_POSTS - state.posts);
}

/** Raison d'un refus de rédaction pendant l'essai, pour les rapports et le suivi des demandes. */
export function trialLimitReason(state: TrialState): string {
  return state.expired
    ? 'Essai gratuit terminé : la rédaction reprendra avec l’abonnement.'
    : `Limite de l’essai gratuit atteinte (${TRIAL_MAX_POSTS} posts rédigés) : la rédaction reprendra avec l’abonnement.`;
}

/** Bandeau d'essai : organisations en essai dont la personne gère au moins un espace. */
export async function trialBanners(
  db: Database,
  userId: string,
  now: Date,
): Promise<(TrialState & { readonly orgName: string; readonly workspaceId: string; readonly canSubscribe: boolean })[]> {
  const orgs = await asUser(db, userId, async (trx) => {
    const workspaces = await trx.selectFrom('workspaces').select(['id', 'org_id']).orderBy('created_at').execute();
    // Organisation -> premier espace géré (lien vers la page d'abonnement) et rôle propriétaire.
    const managed = new Map<string, { workspaceId: string; owner: boolean }>();
    for (const w of workspaces) {
      const role = await workspaceRole(trx, userId, w.id);
      if (canManageContent(role) && !managed.has(w.org_id)) managed.set(w.org_id, { workspaceId: w.id, owner: role === 'owner' });
    }
    return [...managed];
  });
  if (orgs.length === 0) return [];
  // L'appartenance est vérifiée ci-dessus ; les compteurs portent sur toute l'organisation.
  return asSystem(db, async (trx) => {
    const result: (TrialState & { orgName: string; workspaceId: string; canSubscribe: boolean })[] = [];
    for (const [orgId, { workspaceId, owner }] of orgs) {
      const state = await trialStateForOrg(trx, orgId, now);
      if (!state.onTrial) continue;
      const org = await trx.selectFrom('organizations').select(['name', 'kind']).where('id', '=', orgId).executeTakeFirstOrThrow();
      // L'essai et ses compteurs sont ceux de l'agence : le contact d'un client n'en voit rien.
      if (!owner && org.kind === 'agence') continue;
      result.push({ ...state, orgName: org.name, workspaceId, canSubscribe: owner });
    }
    return result;
  });
}

/** Un nouveau compte LinkedIn peut-il être connecté ? */
export function canConnectAccount(state: TrialState): { readonly ok: true } | { readonly ok: false; readonly code: ConnectRefusal } {
  if (state.subscriptionEnded) return { ok: false, code: 'abonnement_termine' };
  if (!state.onTrial) return { ok: true };
  if (state.expired) return { ok: false, code: 'essai_termine' };
  return state.accounts < TRIAL_MAX_ACCOUNTS ? { ok: true } : { ok: false, code: 'essai_comptes' };
}

export type ConnectRefusal = 'essai_comptes' | 'essai_termine' | 'abonnement_termine';

/** Motif d'un refus de connexion, avec l'action suivante. */
export function connectRefusalMessage(code: ConnectRefusal): string {
  if (code === 'abonnement_termine') return 'Votre abonnement est terminé : réabonnez-vous depuis la page Abonnement pour connecter un nouveau compte.';
  if (code === 'essai_termine') return 'L’essai gratuit est terminé : choisissez une formule depuis la page Abonnement pour connecter un nouveau compte.';
  return `L’essai gratuit est limité à ${TRIAL_MAX_ACCOUNTS} comptes LinkedIn : choisissez une formule depuis la page Abonnement pour en connecter davantage.`;
}

export interface ConnectionLimit {
  readonly code: ConnectRefusal;
  /** Le propriétaire choisit une formule ; les autres font prévenir leur administrateur. */
  readonly canSubscribe: boolean;
}

/** Un nouveau compte serait-il refusé ? À dire avant d'inviter et avant LinkedIn (W2-05). */
export async function connectionLimit(db: Database, userId: string, workspaceId: string, now: Date): Promise<ConnectionLimit | null> {
  const role = await asUser(db, userId, (trx) => workspaceRole(trx, userId, workspaceId));
  if (role === null) throw new NotFoundError('Espace');
  return asSystem(db, async (trx) => {
    const allowed = canConnectAccount(await trialStateForWorkspace(trx, workspaceId, now));
    return allowed.ok ? null : { code: allowed.code, canSubscribe: role === 'owner' };
  });
}

/** Même contrôle pour le profil de la personne : renouveler une connexion existante reste possible. */
export async function profileConnectionLimit(db: Database, userId: string, workspaceId: string, now: Date): Promise<ConnectionLimit | null> {
  const limit = await connectionLimit(db, userId, workspaceId, now);
  if (limit === null) return null;
  const held = await asSystem(db, (trx) => trx.selectFrom('social_accounts').select('id').where('workspace_id', '=', workspaceId).where('holder_user_id', '=', userId).where('kind', '=', 'profile').executeTakeFirst());
  return held === undefined ? limit : null;
}

const CONNECTION_LIMIT_NOTICE_HOURS = 24;

/**
 * Un collaborateur bute sur la limite : ceux qui peuvent la lever sont prévenus, une fois par
 * personne, par motif et par jour. Renvoie vrai si quelqu'un d'autre que lui est au courant.
 * `accord` : chez une agence abonnée, la personne demande à ajouter un compte (X2-03).
 */
export async function notifyConnectionLimit(db: Database, userId: string, workspaceId: string, now: Date, reason: 'limite' | 'accord' = 'limite'): Promise<boolean> {
  const role = await asUser(db, userId, (trx) => workspaceRole(trx, userId, workspaceId));
  if (role === null) throw new NotFoundError('Espace');
  return asSystem(db, async (trx) => {
    const workspace = await trx.selectFrom('workspaces as w').innerJoin('organizations as o', 'o.id', 'w.org_id').select(['w.org_id', 'w.name', 'o.kind']).where('w.id', '=', workspaceId).executeTakeFirstOrThrow();
    const owners = await orgRecipients(trx, workspace.org_id);
    // Dans une agence, seul le propriétaire gère l'abonnement : les contacts du client n'y peuvent rien.
    const admins = workspace.kind === 'agence' ? [] : await trx.selectFrom('workspace_members').select('user_id').where('workspace_id', '=', workspaceId).where('role', '=', 'admin').execute();
    const recipients = [...new Set([...owners, ...admins.map((a) => a.user_id)])].filter((id) => id !== userId);
    if (recipients.length === 0) return false;
    const since = new Date(now.getTime() - CONNECTION_LIMIT_NOTICE_HOURS * 3_600_000);
    const recent = await trx
      .selectFrom('notifications')
      .select('id')
      .where('kind', '=', 'limite_comptes')
      .where('workspace_id', '=', workspaceId)
      .where('created_at', '>', since)
      .where(sql<string>`payload ->> 'memberId'`, '=', userId)
      .where(sql<string>`coalesce(payload ->> 'reason', 'limite')`, '=', reason)
      .limit(1)
      .executeTakeFirst();
    if (recent !== undefined) return true;
    const person = await trx.selectFrom('users').select(['full_name', 'email']).where('id', '=', userId).executeTakeFirstOrThrow();
    const payload = JSON.stringify({ workspaceId, workspaceName: workspace.name, memberId: userId, memberName: person.full_name ?? person.email, limit: TRIAL_MAX_ACCOUNTS, ...(reason === 'accord' && { reason }) });
    await trx
      .insertInto('notifications')
      .values(recipients.flatMap((id) => (['email', 'in_app'] as const).map((channel) => ({ user_id: id, workspace_id: workspaceId, kind: 'limite_comptes', channel, payload, created_at: now }))))
      .execute();
    return true;
  });
}

/** Relances de fin d'essai : trois jours avant, la veille, puis le jour de la fin. */
export const TRIAL_REMINDER_STEPS = [
  { key: 'j3', daysBefore: 3 },
  { key: 'j1', daysBefore: 1 },
  { key: 'fin', daysBefore: 0 },
] as const;

/** Au-delà, un essai terminé n'est plus relancé (organisations anciennes à la mise en service). */
const TRIAL_REMINDER_LATE_DAYS = 2;

export interface TrialReminder {
  readonly orgId: string;
  readonly step: (typeof TRIAL_REMINDER_STEPS)[number]['key'];
  readonly endsAt: Date;
  readonly ownerIds: readonly string[];
}

/** Relances dues ; chacune n'est renvoyée qu'une fois par date de fin. L'appelant envoie les messages. */
export async function dueTrialReminders(db: Database, now: Date): Promise<TrialReminder[]> {
  const from = new Date(now.getTime() - TRIAL_REMINDER_LATE_DAYS * 86_400_000);
  const to = new Date(now.getTime() + TRIAL_REMINDER_STEPS[0].daysBefore * 86_400_000);
  return asSystem(db, async (trx) => {
    const orgs = await trx
      .selectFrom('organizations as o')
      .select(['o.id', 'o.trial_ends_at', 'o.trial_reminders_sent'])
      .where('o.trial_ends_at', '>=', from)
      .where('o.trial_ends_at', '<=', to)
      .where((eb) => eb.not(eb.exists(eb.selectFrom('subscriptions as s').select('s.org_id').whereRef('s.org_id', '=', 'o.id').where('s.status', 'in', ['active', 'past_due', 'unpaid', 'canceled']))))
      .execute();
    const reminders: TrialReminder[] = [];
    for (const org of orgs) {
      const endsAt = org.trial_ends_at as Date;
      const daysLeft = (endsAt.getTime() - now.getTime()) / 86_400_000;
      const stamp = (key: string) => `${key}:${endsAt.toISOString()}`;
      // L'étape la plus avancée atteinte ; les précédentes sont considérées comme faites (pas de rafale).
      const step = [...TRIAL_REMINDER_STEPS].reverse().find((s) => daysLeft <= s.daysBefore);
      if (step === undefined || org.trial_reminders_sent.includes(stamp(step.key))) continue;
      const done = TRIAL_REMINDER_STEPS.filter((s) => s.daysBefore >= step.daysBefore).map((s) => stamp(s.key));
      await trx.updateTable('organizations').set({ trial_reminders_sent: [...new Set([...org.trial_reminders_sent, ...done])] }).where('id', '=', org.id).execute();
      const owners = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', org.id).where('role', '=', 'owner').execute();
      reminders.push({ orgId: org.id, step: step.key, endsAt, ownerIds: owners.map((o) => o.user_id) });
    }
    return reminders;
  });
}

// --- M9 : relances pendant l'essai, déclenchées par ce que fait le client (docs/cadrage/02-ce-qui-manque.md) ---

/**
 * Chaque relance n'est envoyée qu'une fois par organisation, et seulement si l'action attendue
 * n'est pas faite au moment de l'envoi : un client qui avance ne reçoit rien. Une relance au plus
 * par jour ; les trois derniers jours appartiennent aux rappels de fin d'essai.
 */
export const TRIAL_NUDGES = ['premier_post', 'demarrage', 'connexion', 'equipe'] as const;
export type TrialNudgeStep = (typeof TRIAL_NUDGES)[number];
/** Délai après l'inscription avant chaque relance « en attente d'une action ». */
export const TRIAL_NUDGE_AFTER_HOURS: Readonly<Record<Exclude<TrialNudgeStep, 'premier_post'>, number>> = { demarrage: 24, connexion: 48, equipe: 7 * 24 };
const NUDGE_GAP_HOURS = 20;
const NUDGE_QUIET_DAYS_BEFORE_END = 3;

export interface TrialNudge {
  readonly orgId: string;
  readonly workspaceId: string;
  readonly step: TrialNudgeStep;
  readonly ownerIds: readonly string[];
  /** Premier post publié : son lien, s'il est connu. */
  readonly postUrl: string | null;
  /** Démarrage et connexion : le site est-il déjà indiqué ? */
  readonly hasWebsite: boolean;
  /** Démarrage et connexion : le début des posts d'exemple rédigés à partir du site, à montrer dans l'e-mail. */
  readonly samples: readonly { readonly summary: string; readonly excerpt: string }[];
}

/** Assez pour donner envie de lire la suite, sans recopier le post dans l'e-mail. */
const SAMPLE_EXCERPT_CHARS = 280;

export function sampleExcerpt(body: string): string {
  const text = body.trim();
  if (text.length <= SAMPLE_EXCERPT_CHARS) return text;
  const cut = text.slice(0, SAMPLE_EXCERPT_CHARS);
  const space = cut.search(/\s\S*$/);
  return `${(space > SAMPLE_EXCERPT_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Relances dues ; l'appelant envoie les messages. */
export async function dueTrialNudges(db: Database, now: Date): Promise<TrialNudge[]> {
  return asSystem(db, async (trx) => {
    const orgs = await trx
      .selectFrom('organizations as o')
      .select([
        'o.id',
        'o.created_at',
        'o.trial_ends_at',
        'o.trial_reminders_sent',
        sql<boolean>`exists (select 1 from editorial_lines l join workspaces w on w.id = l.workspace_id where w.org_id = o.id and l.created_by is not null)`.as('has_line'),
        sql<number>`(select count(*)::int from social_accounts a join workspaces w on w.id = a.workspace_id where w.org_id = o.id)`.as('accounts'),
        sql<number>`(select count(distinct u.user_id)::int from (select m.user_id from workspace_members m join workspaces w on w.id = m.workspace_id where w.org_id = o.id union select om.user_id from org_members om where om.org_id = o.id) u)`.as('members'),
        sql<string | null>`(select p.external_post_url from posts p join workspaces w on w.id = p.workspace_id where w.org_id = o.id and p.status = 'publie' order by p.published_at limit 1)`.as('first_post_url'),
        sql<boolean>`exists (select 1 from posts p join workspaces w on w.id = p.workspace_id where w.org_id = o.id and p.status = 'publie')`.as('has_post'),
      ])
      .where('o.trial_ends_at', '>', now)
      .where('o.status', '=', 'active')
      .where((eb) => eb.not(eb.exists(eb.selectFrom('subscriptions as s').select('s.org_id').whereRef('s.org_id', '=', 'o.id'))))
      .execute();
    const nudges: TrialNudge[] = [];
    for (const org of orgs) {
      const sent = org.trial_reminders_sent;
      const stamps = sent.filter((s) => s.startsWith('relance:'));
      const last = stamps.map((s) => Date.parse(s.split('|')[1] ?? '')).filter((t) => Number.isFinite(t)).sort((a, b) => b - a)[0];
      if (last !== undefined && now.getTime() - last < NUDGE_GAP_HOURS * 3_600_000) continue;
      const already = (step: TrialNudgeStep) => stamps.some((s) => s.startsWith(`relance:${step}|`));
      const hours = (now.getTime() - org.created_at.getTime()) / 3_600_000;
      const quiet = ((org.trial_ends_at as Date).getTime() - now.getTime()) / 86_400_000 <= NUDGE_QUIET_DAYS_BEFORE_END;
      let step: TrialNudgeStep | null = null;
      if (org.has_post && !already('premier_post')) step = 'premier_post';
      else if (quiet) step = null;
      else if (!org.has_line && org.accounts === 0 && hours >= TRIAL_NUDGE_AFTER_HOURS.demarrage && !already('demarrage')) step = 'demarrage';
      else if (org.accounts === 0 && hours >= TRIAL_NUDGE_AFTER_HOURS.connexion && !already('connexion')) step = 'connexion';
      else if (org.accounts > 0 && org.members <= 1 && hours >= TRIAL_NUDGE_AFTER_HOURS.equipe && !already('equipe')) step = 'equipe';
      if (step === null) continue;
      const workspace = await trx.selectFrom('workspaces').select(['id', 'website', 'sample_posts']).where('org_id', '=', org.id).orderBy('created_at').executeTakeFirst();
      if (workspace === undefined) continue;
      await trx.updateTable('organizations').set({ trial_reminders_sent: [...sent, `relance:${step}|${now.toISOString()}`] }).where('id', '=', org.id).execute();
      const owners = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', org.id).where('role', '=', 'owner').execute();
      const waiting = step === 'demarrage' || step === 'connexion';
      nudges.push({
        orgId: org.id,
        workspaceId: workspace.id,
        step,
        ownerIds: owners.map((o) => o.user_id),
        postUrl: step === 'premier_post' ? org.first_post_url : null,
        hasWebsite: workspace.website !== null,
        samples: waiting ? (parseStarterSamples(workspace.sample_posts) ?? []).map((sample) => ({ summary: sample.summary, excerpt: sampleExcerpt(sample.body) })) : [],
      });
    }
    return nudges;
  });
}

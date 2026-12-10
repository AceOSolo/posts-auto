/**
 * Droit à rédiger et à publier d'un espace (ONB-06, FAC-04, FAC-06, RÈG-19, RÈG-20) :
 *
 * - pilote : organisation créée à la main, sans essai ni abonnement (Secutop) : aucune limite ;
 * - essai : 10 posts et 3 comptes pour toute l'organisation, 14 jours (billing/trial.ts) ;
 * - essai terminé sans abonnement : plus de rédaction, la publication continue ;
 * - abonné : quota de la formule par compte actif, mutualisé dans l'espace [C6], plus les
 *   packs achetés, sur la période de facturation en cours (RÈG-20 : date anniversaire) ;
 * - impayé depuis 14 jours ou plus (FAC-06) : ni rédaction ni publication ; les données
 *   sont conservées.
 *
 * Seules les premières rédactions comptent (RÈG-19) ; chaque image générée compte.
 */
import { DEFAULT_WORKSPACE_CALENDAR, startOfLocalMonth } from '@posts-auto/core';
import { type Database, type Tx, asSystem } from '@posts-auto/db';
import { sql } from 'kysely';
import { isOrgSuspended } from '../admin/suspension.ts';
import { RefusedError } from '../errors.ts';
import { TRIAL_MAX_POSTS, trialStateForOrg } from './trial.ts';

/** FAC-06 : suspension à J+14 d'un impayé. */
export const UNPAID_SUSPENSION_DAYS = 14;

/** `editor_suspended` : suspension décidée par l'éditeur, indépendante du paiement. */
export type BillingMode = 'pilot' | 'trial' | 'trial_over' | 'subscribed' | 'suspended' | 'editor_suspended';

export interface Quota {
  readonly used: number;
  /** null : pas de plafond. */
  readonly limit: number | null;
  readonly remaining: number | null;
}

export interface Allowance {
  readonly orgId: string;
  readonly mode: BillingMode;
  readonly planKey: string | null;
  readonly periodStart: Date | null;
  readonly periodEnd: Date | null;
  /** Compteur qui décide de la rédaction. En essai, il porte sur toute l'organisation. */
  readonly posts: Quota;
  /** Posts rédigés par cet espace seul, sur la même période : le chiffre à montrer pour un client. */
  readonly workspacePosts: number;
  readonly images: Quota;
  /** Images ajoutées par les packs du mois de quota : elles s'ajoutent au budget d'images de l'espace. */
  readonly imagePacks: number;
  readonly canPublish: boolean;
  readonly overagePolicy: 'suspend' | 'packs';
  /** Pourquoi la rédaction s'arrête (rapports, suivi des demandes), quand elle s'arrête. */
  readonly reason: string | null;
  /** Ce qui sera dit quand le quota sera épuisé (rédaction en cours qui atteint le plafond). */
  readonly limitReason: string;
  /**
   * La raison à écrire dans ce que tous les membres de l'espace lisent (rapports, suivi des
   * demandes, e-mails) : chez une agence, sans rien de sa facturation ni de ses autres clients.
   */
  readonly memberReason: string;
}

const quota = (used: number, limit: number | null): Quota => ({ used, limit, remaining: limit === null ? null : Math.max(0, limit - used) });
const EDITOR_SUSPENDED = 'Service suspendu par l’éditeur : la rédaction et la publication sont arrêtées, vos données sont conservées. Contactez le support.';
/** M13 : abonnement en pause, à la demande du client. */
const PAUSED = (until: Date) =>
  `Abonnement en pause jusqu’au ${new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: 'Europe/Paris' }).format(until)} : ni rédaction ni publication, rien n’est facturé, vos données sont conservées. Il reprend seul à cette date.`;
const SUSPENDED = 'Abonnement impayé : la rédaction et la publication sont suspendues jusqu’au règlement. Les données sont conservées 90 jours après la suspension.';
const CANCELED_UNPAID = 'Abonnement résilié pour impayé : la rédaction et la publication sont suspendues. Les données sont conservées 90 jours après la suspension.';
const CANCELED = 'Abonnement résilié : la rédaction est arrêtée ; les posts déjà validés partent toujours.';
const CLOSING = 'Fermeture demandée : la rédaction et la publication sont arrêtées. Annulez la fermeture pour reprendre.';
const TRIAL_OVER = 'Essai gratuit terminé : la rédaction reprendra avec l’abonnement.';
const TRIAL_LIMIT = `Limite de l’essai gratuit atteinte (${TRIAL_MAX_POSTS} posts rédigés) : la rédaction reprendra avec l’abonnement.`;
const QUOTA_PACKS = 'Quota de posts du mois atteint : achetez un pack pour continuer, ou attendez le mois de quota suivant.';
const QUOTA_SUSPEND = 'Quota de posts du mois atteint : la rédaction reprendra au début du mois de quota suivant.';
const OVER_WORKSPACE_LIMIT = (max: number) =>
  `Votre formule permet ${max} espace${max > 1 ? 's' : ''} : la rédaction est arrêtée dans celui-ci. Passez à la formule Agence pour la reprendre ; les posts déjà validés partent toujours.`;

/** M13 : l'abonnement est-il en pause à cette date ? */
export function isPaused(sub: { readonly paused_until: Date | null }, now: Date): boolean {
  return sub.paused_until !== null && sub.paused_until.getTime() > now.getTime();
}

/** FAC-06 : l'abonnement est-il suspendu pour impayé à cette date ? */
export function isUnpaidSuspended(sub: { readonly status: string; readonly past_due_since: Date | null }, now: Date): boolean {
  if (sub.status === 'incomplete') return false;
  // Résilié pour impayé : la suspension continue jusqu'au règlement.
  if (sub.status === 'canceled') return sub.past_due_since !== null;
  if (sub.status === 'unpaid') return true;
  return sub.past_due_since !== null && (now.getTime() - sub.past_due_since.getTime()) / 86_400_000 >= UNPAID_SUSPENSION_DAYS;
}

/** FAC-06, côté action d'une personne : l'impayé interdit-il de publier ? */
export async function isPublicationBlockedByPayment(trx: Tx, orgId: string, now: Date): Promise<boolean> {
  const org = await trx.selectFrom('organizations').select('status').where('id', '=', orgId).executeTakeFirstOrThrow();
  if (org.status !== 'active' && org.status !== 'past_due') return true;
  const sub = await trx.selectFrom('subscriptions').select(['status', 'past_due_since', 'paused_until']).where('org_id', '=', orgId).executeTakeFirst();
  return sub !== undefined && (isUnpaidSuspended(sub, now) || isPaused(sub, now));
}

/** FAC-06, côté tâches de fond : même règle que `isUnpaidSuspended`, dans la requête. */
export function workspaceNotBlockedByPayment(column: string, now: Date) {
  const limit = new Date(now.getTime() - UNPAID_SUSPENSION_DAYS * 86_400_000);
  return sql<boolean>`exists (
    select 1 from workspaces bw
    join organizations bo on bo.id = bw.org_id
    left join subscriptions bs on bs.org_id = bo.id
    where bw.id = ${sql.ref(column)}
      and bw.status <> 'closed'
      and bo.status in ('active', 'past_due')
      and (
        bs.org_id is null
        or bs.status = 'incomplete'
        or (bs.status = 'canceled' and bs.past_due_since is null)
        or (bs.status in ('active', 'past_due') and (bs.past_due_since is null or bs.past_due_since > ${limit}) and (bs.paused_until is null or bs.paused_until <= ${now}))
      )
  )`;
}

/**
 * Comptes facturés : ceux qui peuvent publier. Un compte expiré, en pause (LNK-07) ou
 * déconnecté sort de la quantité à la période suivante.
 */
export const BILLABLE_ACCOUNT_STATUSES = ['connected', 'expiring'] as const;

/** Comptes qui ouvrent droit au quota : un compte expiré reste payé jusqu'à la fin de la période. */
export const QUOTA_ACCOUNT_STATUSES = [...BILLABLE_ACCOUNT_STATUSES, 'expired'] as const;

/**
 * Droit d'appeler l'IA, pour toutes ses fonctions (rédaction, retouches, reprises, visuels) :
 * ni après l'essai, ni après une résiliation, ni pendant une suspension. Un quota épuisé ne
 * coupe que les nouveaux posts : retouches et reprises n'y comptent pas (RÈG-19).
 */
export function canUseAi(allowance: Pick<Allowance, 'mode'>): boolean {
  return allowance.mode === 'pilot' || allowance.mode === 'trial' || allowance.mode === 'subscribed';
}

/** Le contact d'un client d'agence : l'abonnement et ses limites sont ceux de l'agence. */
export async function isAgencyContactOfOrg(trx: Tx, userId: string, orgId: string): Promise<boolean> {
  const org = await trx.selectFrom('organizations').select('kind').where('id', '=', orgId).executeTakeFirstOrThrow();
  if (org.kind !== 'agence') return false;
  const owner = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', orgId).where('user_id', '=', userId).where('role', '=', 'owner').executeTakeFirst();
  return owner === undefined;
}

/**
 * Refuse une action d'IA demandée par une personne quand l'espace n'y a plus droit. Le contact
 * d'un client d'agence reçoit le motif neutre, même depuis un onglet resté ouvert (X1-02).
 */
export async function assertAiAllowed(db: Database, userId: string, workspaceId: string, now: Date): Promise<void> {
  await asSystem(db, async (trx) => {
    const allowance = await allowanceForWorkspace(trx, workspaceId, now);
    if (canUseAi(allowance)) return;
    if (await isAgencyContactOfOrg(trx, userId, allowance.orgId)) throw new RefusedError('redaction_en_pause', PAUSED_BY_AGENCY);
    throw new RefusedError('ia_non_incluse', allowance.reason ?? 'L’IA est en pause sur cet espace.');
  });
}

/** IA indisponible sur cet espace : pourquoi, et le lien utile à cette personne. */
export interface AiPause {
  readonly message: string;
  readonly action: string | null;
  readonly href: string | null;
}

const CLOSING_FOR_MEMBER = 'Fermeture demandée : la rédaction et la publication sont arrêtées. Le propriétaire de l’organisation peut l’annuler.';

/** Pour le contact d'un client d'agence : l'état de son espace, jamais la facturation de l'agence. */
export const PAUSED_BY_AGENCY = 'La rédaction est en pause sur cet espace : votre agence peut la reprendre.';

/** Même règle pour une fonction que l'offre de l'agence ne comprend pas. */
export const FEATURE_BY_AGENCY = 'Cette fonction n’est pas activée sur cet espace : votre agence peut s’en occuper.';

/** Ce qu'on affiche à la place d'un bouton d'IA ; null quand l'IA est disponible. */
export function aiPauseOf(allowance: Pick<Allowance, 'mode' | 'reason'>, workspaceId: string, isOwner: boolean): AiPause | null {
  if (canUseAi(allowance)) return null;
  const ws = encodeURIComponent(workspaceId);
  const message = allowance.reason ?? 'L’IA est en pause sur cet espace.';
  if (allowance.mode === 'editor_suspended') {
    if (allowance.reason !== CLOSING) return { message, action: null, href: null };
    return isOwner ? { message, action: 'Annuler la fermeture', href: `/espaces/${ws}` } : { message: CLOSING_FOR_MEMBER, action: null, href: null };
  }
  if (!isOwner) return { message, action: 'Voir l’abonnement', href: `/abonnement/${ws}` };
  return { message, action: allowance.mode === 'suspended' ? 'Régler' : 'Choisir une formule', href: `/abonnement/${ws}` };
}

/** Même décision que `assertAiAllowed`, pour remplacer les boutons avant le clic. */
export async function aiPauseFor(db: Database, userId: string, workspaceId: string, now: Date): Promise<AiPause | null> {
  return asSystem(db, async (trx) => {
    const allowance = await allowanceForWorkspace(trx, workspaceId, now);
    if (canUseAi(allowance)) return null;
    const owner = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', allowance.orgId).where('user_id', '=', userId).where('role', '=', 'owner').executeTakeFirst();
    if (owner === undefined && (allowance.mode === 'trial_over' || allowance.mode === 'suspended')) {
      const org = await trx.selectFrom('organizations').select('kind').where('id', '=', allowance.orgId).executeTakeFirstOrThrow();
      if (org.kind === 'agence') return { message: PAUSED_BY_AGENCY, action: null, href: null };
    }
    return aiPauseOf(allowance, workspaceId, owner !== undefined);
  });
}

/** Même règle que `canUseAi`, dans la requête des tâches de fond. */
export function workspaceMayUseAi(column: string, now: Date) {
  const limit = new Date(now.getTime() - UNPAID_SUSPENSION_DAYS * 86_400_000);
  return sql<boolean>`exists (
    select 1 from workspaces aw
    join organizations ao on ao.id = aw.org_id
    left join subscriptions asub on asub.org_id = ao.id
    where aw.id = ${sql.ref(column)}
      and ao.status in ('active', 'past_due')
      and not exists (select 1 from org_suspensions os where os.org_id = ao.id and os.lifted_at is null)
      and (
        (asub.status in ('active', 'past_due') and (asub.past_due_since is null or asub.past_due_since > ${limit}) and (asub.paused_until is null or asub.paused_until <= ${now}))
        or ((asub.org_id is null or asub.status = 'incomplete') and (ao.trial_ends_at is null or ao.trial_ends_at > ${now}))
      )
  )`;
}

async function usage(trx: Tx, workspaceId: string, since: Date, kind: 'text' | 'image'): Promise<number> {
  const row = await trx
    .selectFrom('ai_usage')
    .select(kind === 'text' ? sql<number>`count(*)::int`.as('n') : sql<number>`coalesce(sum(units), 0)::int`.as('n'))
    .where('workspace_id', '=', workspaceId)
    .where('kind', '=', kind)
    .where('counted_in_quota', '=', true)
    .where('at', '>=', since)
    .executeTakeFirstOrThrow();
  return row.n;
}

/**
 * Images générées sur le mois en cours, partout le même chiffre (VIS-05, FAC-04) : le mois de
 * quota pour un abonné, le mois civil de l'espace sinon.
 */
export async function imagesUsedThisMonth(trx: Tx, workspaceId: string, now: Date): Promise<number> {
  const workspace = await trx.selectFrom('workspaces').select(['timezone', 'org_id']).where('id', '=', workspaceId).executeTakeFirstOrThrow();
  const sub = await trx.selectFrom('subscriptions').select(['status', 'current_period_start', 'current_period_end']).where('org_id', '=', workspace.org_id).executeTakeFirst();
  const since =
    sub !== undefined && sub.status !== 'canceled' && sub.status !== 'incomplete'
      ? quotaWindow(sub.current_period_start, sub.current_period_end, now).start
      : startOfLocalMonth(now, { ...DEFAULT_WORKSPACE_CALENDAR, timeZone: workspace.timezone });
  const row = await trx
    .selectFrom('ai_usage')
    .select(sql<number>`coalesce(sum(units), 0)::int`.as('n'))
    .where('workspace_id', '=', workspaceId)
    .where('kind', '=', 'image')
    .where('at', '>=', since)
    .executeTakeFirstOrThrow();
  return row.n;
}

/**
 * RÈG-20 : le quota est mensuel, remis à zéro à la date anniversaire, y compris pour un
 * abonnement annuel. Renvoie le mois de quota qui contient « now », borné à la période payée.
 */
export function quotaWindow(periodStart: Date, periodEnd: Date, now: Date): { start: Date; end: Date } {
  const monthsFrom = (months: number) => {
    const d = new Date(periodStart);
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + months);
    // 31 janvier + 1 mois = 28 ou 29 février (dernier jour du mois), pas 3 mars.
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
    return d;
  };
  let k = 0;
  while (k < 12 && monthsFrom(k + 1).getTime() <= now.getTime() && monthsFrom(k + 1).getTime() < periodEnd.getTime()) k += 1;
  const end = monthsFrom(k + 1);
  return { start: monthsFrom(k), end: end.getTime() > periodEnd.getTime() ? periodEnd : end };
}

export async function allowanceForWorkspace(trx: Tx, workspaceId: string, now: Date): Promise<Allowance> {
  const allowance = await readAllowance(trx, workspaceId, now);
  // Pendant et après l'essai, `posts` totalise l'organisation : la part de l'espace se compte à part.
  const orgWide = allowance.mode === 'trial' || allowance.mode === 'trial_over';
  const org = await trx.selectFrom('organizations').select('kind').where('id', '=', allowance.orgId).executeTakeFirstOrThrow();
  return {
    ...allowance,
    workspacePosts: orgWide ? await usage(trx, workspaceId, new Date(0), 'text') : allowance.posts.used,
    memberReason: org.kind === 'agence' ? PAUSED_BY_AGENCY : (allowance.reason ?? allowance.limitReason),
  };
}

async function readAllowance(trx: Tx, workspaceId: string, now: Date): Promise<Omit<Allowance, 'workspacePosts' | 'memberReason'>> {
  const workspace = await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow();
  const orgId = workspace.org_id;
  const sub = await trx.selectFrom('subscriptions').selectAll().where('org_id', '=', orgId).executeTakeFirst();
  const base = { orgId, planKey: sub?.plan_key ?? null, overagePolicy: (sub?.overage_policy ?? 'suspend') as 'suspend' | 'packs' };

  const closing = await trx
    .selectFrom('workspaces as cw')
    .innerJoin('organizations as co', 'co.id', 'cw.org_id')
    .select(['cw.status as workspace_status', 'co.status as org_status'])
    .where('cw.id', '=', workspaceId)
    .executeTakeFirstOrThrow();
  if (closing.workspace_status === 'closed' || closing.org_status === 'closed') {
    return { ...base, mode: 'editor_suspended', periodStart: null, periodEnd: null, posts: quota(0, 0), images: quota(0, 0), imagePacks: 0, canPublish: false, reason: CLOSING, limitReason: CLOSING };
  }

  if (await isOrgSuspended(trx, orgId)) {
    return {
      ...base,
      mode: 'editor_suspended',
      periodStart: null,
      periodEnd: null,
      posts: quota(0, 0),
      images: quota(0, 0),
      imagePacks: 0,
      canPublish: false,
      reason: EDITOR_SUSPENDED,
      limitReason: EDITOR_SUSPENDED,
    };
  }

  if (sub !== undefined && sub.status !== 'canceled' && sub.status !== 'incomplete') {
    const { start: periodStart, end: periodEnd } = quotaWindow(sub.current_period_start, sub.current_period_end, now);
    if (isUnpaidSuspended(sub, now)) {
      return {
        ...base,
        mode: 'suspended',
        periodStart,
        periodEnd,
        posts: quota(0, 0),
        images: quota(0, 0),
        imagePacks: 0,
        canPublish: false,
        reason: SUSPENDED,
        limitReason: SUSPENDED,
      };
    }
    if (isPaused(sub, now)) {
      const reason = PAUSED(sub.paused_until as Date);
      return { ...base, mode: 'suspended', periodStart, periodEnd, posts: quota(0, 0), images: quota(0, 0), imagePacks: 0, canPublish: false, reason, limitReason: reason };
    }
    const plan = await trx.selectFrom('plans').select(['posts_per_account', 'images_per_account', 'max_workspaces']).where('key', '=', sub.plan_key).executeTakeFirstOrThrow();
    // Formule changée pour une formule à moins d'espaces : les plus anciens restent actifs.
    if (plan.max_workspaces !== null) {
      const kept = await trx.selectFrom('workspaces').select('id').where('org_id', '=', orgId).orderBy('created_at').orderBy('id').limit(plan.max_workspaces).execute();
      if (!kept.some((w) => w.id === workspaceId)) {
        const reason = OVER_WORKSPACE_LIMIT(plan.max_workspaces);
        return {
          ...base,
          mode: 'subscribed',
          periodStart,
          periodEnd,
          posts: quota(await usage(trx, workspaceId, periodStart, 'text'), 0),
          images: quota(await imagesUsedThisMonth(trx, workspaceId, now), 0),
          imagePacks: 0,
          canPublish: true,
          reason,
          limitReason: reason,
        };
      }
    }
    const accounts = await trx
      .selectFrom('social_accounts')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('workspace_id', '=', workspaceId)
      .where('status', 'in', [...QUOTA_ACCOUNT_STATUSES])
      .executeTakeFirstOrThrow();
    const packs = await trx
      .selectFrom('quota_packs')
      .select([sql<number>`coalesce(sum(posts), 0)::int`.as('posts'), sql<number>`coalesce(sum(images), 0)::int`.as('images')])
      .where('workspace_id', '=', workspaceId)
      .where('period_start', '=', periodStart)
      .executeTakeFirstOrThrow();
    const posts = quota(await usage(trx, workspaceId, periodStart, 'text'), plan.posts_per_account * accounts.n + packs.posts);
    const imagesUsed = await imagesUsedThisMonth(trx, workspaceId, now);
    const images = quota(imagesUsed, plan.images_per_account === null ? null : plan.images_per_account * accounts.n + packs.images);
    const limitReason = base.overagePolicy === 'packs' ? QUOTA_PACKS : QUOTA_SUSPEND;
    return { ...base, mode: 'subscribed', periodStart, periodEnd, posts, images, imagePacks: packs.images, canPublish: true, reason: posts.remaining === 0 ? limitReason : null, limitReason };
  }

  const canceled = sub !== undefined && sub.status === 'canceled';
  // Résilié pour impayé : la suspension continue jusqu'au règlement (FAC-06).
  if (canceled && sub.past_due_since !== null) {
    return {
      ...base,
      mode: 'suspended',
      periodStart: null,
      periodEnd: null,
      posts: quota(0, 0),
      images: quota(0, 0),
      imagePacks: 0,
      canPublish: false,
      reason: CANCELED_UNPAID,
      limitReason: CANCELED_UNPAID,
    };
  }
  const trial = await trialStateForOrg(trx, orgId, now);
  // Un abonnement résilié ne redonne ni l'essai ni l'accès sans limite du pilote.
  if (trial.endsAt === null && !canceled) {
    // Sans plafond, mais l'usage réel du mois s'affiche : le même chiffre sur tous les écrans.
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    return {
      ...base,
      mode: 'pilot',
      periodStart: null,
      periodEnd: null,
      posts: quota(await usage(trx, workspaceId, monthStart, 'text'), null),
      images: quota(await imagesUsedThisMonth(trx, workspaceId, now), null),
      imagePacks: 0,
      canPublish: true,
      reason: null,
      limitReason: '',
    };
  }
  // Fin d'essai lue sur la date : un paiement commencé mais pas abouti ne prolonge pas l'essai.
  if (canceled || trial.endsAt === null || now.getTime() >= trial.endsAt.getTime()) {
    const reason = canceled ? CANCELED : TRIAL_OVER;
    return {
      ...base,
      mode: 'trial_over',
      periodStart: null,
      periodEnd: trial.endsAt,
      posts: quota(trial.posts, 0),
      images: quota(await imagesUsedThisMonth(trx, workspaceId, now), null),
      imagePacks: 0,
      canPublish: true,
      reason,
      limitReason: reason,
    };
  }
  const posts = quota(trial.posts, TRIAL_MAX_POSTS);
  return {
    ...base,
    mode: 'trial',
    periodStart: null,
    periodEnd: trial.endsAt,
    posts,
    images: quota(await imagesUsedThisMonth(trx, workspaceId, now), null),
    imagePacks: 0,
    canPublish: true,
    reason: posts.remaining === 0 ? TRIAL_LIMIT : null,
    limitReason: TRIAL_LIMIT,
  };
}

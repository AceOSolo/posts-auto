/**
 * Pilotage de la rédaction par l'équipe (GEN-01, GEN-05) : lancer une rédaction, activer la
 * rédaction automatique, suivre son état réel et consulter les rapports. Le coût de l'IA et le
 * modèle utilisé restent au back-office.
 *
 * La rédaction elle-même est faite par la tâche de fond (décision 0005) : l'application
 * note la demande, reprise en quelques secondes.
 */
import { parseCron } from '@posts-auto/core';
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { sql } from 'kysely';
import { canManageContent, workspaceRole } from '../access.ts';
import { audit } from '../audit.ts';
import { PAUSED_BY_AGENCY, allowanceForWorkspace, isAgencyContactOfOrg } from '../billing/allowance.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { readAiHold } from './ai-hold.ts';

/** Comptes qu'une rédaction peut alimenter (mêmes statuts que la tâche de fond). */
const WRITABLE_ACCOUNT_STATUSES = ['connected', 'expiring', 'expired'] as const;

export interface RunSummary {
  readonly id: string;
  readonly kind: 'weekly' | 'request' | 'rework' | 'on_demand';
  readonly status: 'running' | 'done' | 'failed';
  readonly startedAt: Date;
  readonly finishedAt: Date | null;
  readonly created: number;
  readonly withMarkers: number;
  readonly unplaced: number;
  readonly errors: number;
  /** Rédaction terminée sans aucun post : pourquoi, en langage clair. */
  readonly emptyReason: string | null;
}

/**
 * État réel de la rédaction :
 * - `requested` : demandée, elle démarre dans quelques secondes ;
 * - `running` : en cours ;
 * - `retrying` : un essai a échoué, le suivant est programmé ;
 * - `failed` : les essais automatiques sont épuisés, il reste « Réessayer » ;
 * - `held` : service d'IA suspendu, la demande est conservée et repartira seule.
 */
export type GenerationPhase = 'idle' | 'requested' | 'running' | 'retrying' | 'failed' | 'held';

export interface GenerationProgressInfo {
  readonly phase: GenerationPhase;
  readonly retryAt: Date | null;
  /** Posts déjà déposés par la rédaction en cours. */
  readonly postsInRun: number;
}

/** Ce qui empêche de lancer une rédaction, et la page où le régler. */
export interface GenerationBlocker {
  readonly code: 'redaction_sans_compte' | 'redaction_sans_ligne' | 'redaction_quota';
  readonly message: string;
  readonly action: string;
  readonly href: string;
}

export interface GenerationStatus {
  readonly canLaunch: boolean;
  readonly canConfigure: boolean;
  readonly autoGeneration: boolean;
  readonly cron: string;
  readonly requestedAt: Date | null;
  readonly running: boolean;
  readonly phase: GenerationPhase;
  readonly retryAt: Date | null;
  readonly postsInRun: number;
  readonly blocker: GenerationBlocker | null;
  readonly runs: readonly RunSummary[];
  /** Posts rédigés sur la période du quota : le chiffre de la page Abonnement (reprises et images exclues). */
  readonly month: { readonly countedPosts: number };
  /** Pendant l'essai, le compteur porte sur tout l'essai et non sur le mois. */
  readonly onTrial: boolean;
  /** Quota de la période ; `limit` null : sans plafond. */
  readonly quota: { readonly used: number; readonly limit: number | null; readonly remaining: number | null };
  /** Le plafond affiché est commun à tous les espaces de l'organisation (essai d'une agence). */
  readonly sharedQuota: boolean;
  /** Le chiffre de l'espace depuis ses débuts, sans mention de l'essai de l'agence. */
  readonly sinceStart: boolean;
}

interface ReportShape {
  posts?: { remaining?: unknown[] }[];
  unplaced?: { reason?: unknown }[];
  errors?: unknown[];
}

const UNPLACED_REASONS: Record<string, string> = {
  no_slot: 'aucun créneau libre sur la période',
  account_inactive: 'le compte est déconnecté ou en pause',
};

function emptyReason(status: string, report: ReportShape, created: number): string | null {
  if (status !== 'done' || created > 0) return null;
  const reason = Array.isArray(report.unplaced) ? report.unplaced.find((u) => typeof u?.reason === 'string')?.reason : undefined;
  if (typeof reason !== 'string') return 'Tous les créneaux à venir ont déjà leur post.';
  const label = UNPLACED_REASONS[reason] ?? reason;
  return `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
}

function summarize(row: { id: string; kind: string; status: string; started_at: Date; finished_at: Date | null; report: unknown }): RunSummary {
  const report = (row.report ?? {}) as ReportShape;
  const posts = Array.isArray(report.posts) ? report.posts : [];
  return {
    id: row.id,
    kind: row.kind as RunSummary['kind'],
    status: row.status as RunSummary['status'],
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    created: posts.length,
    withMarkers: posts.filter((p) => Array.isArray(p.remaining) && p.remaining.length > 0).length,
    unplaced: Array.isArray(report.unplaced) ? report.unplaced.length : 0,
    errors: Array.isArray(report.errors) ? report.errors.length : 0,
    emptyReason: emptyReason(row.status, report, posts.length),
  };
}

async function requireRole(db: Database, userId: string, workspaceId: string) {
  return asUser(db, userId, async (trx) => {
    const role = await workspaceRole(trx, userId, workspaceId);
    if (role === null) throw new NotFoundError('Espace');
    return role;
  });
}

/** État réel de la rédaction d'un espace (page Rédaction, écran de fin du démarrage). */
export async function generationProgress(trx: Tx, workspaceId: string, now: Date): Promise<GenerationProgressInfo> {
  const ws = await trx.selectFrom('workspaces').select(['generation_requested_at', 'generation_retry_at']).where('id', '=', workspaceId).executeTakeFirstOrThrow();
  const latest = await trx
    .selectFrom('generation_runs')
    .select(['id', 'status', 'started_at'])
    .where('workspace_id', '=', workspaceId)
    .where('kind', '=', 'weekly')
    .orderBy('started_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (latest?.status === 'running') {
    const written = await trx.selectFrom('posts').select((eb) => eb.fn.countAll<string>().as('n')).where('generation_run_id', '=', latest.id).executeTakeFirstOrThrow();
    return { phase: 'running', retryAt: null, postsInRun: Number(written.n) };
  }
  const requested = ws.generation_requested_at !== null && (latest === undefined || ws.generation_requested_at.getTime() > latest.started_at.getTime());
  const unfinished = requested || ws.generation_retry_at !== null || latest?.status === 'failed';
  if (unfinished) {
    const hold = await readAiHold(trx, now);
    if (hold !== null) return { phase: 'held', retryAt: hold.until, postsInRun: 0 };
  }
  if (requested) return { phase: 'requested', retryAt: null, postsInRun: 0 };
  if (ws.generation_retry_at !== null) return { phase: 'retrying', retryAt: ws.generation_retry_at, postsInRun: 0 };
  return { phase: latest?.status === 'failed' ? 'failed' : 'idle', retryAt: null, postsInRun: 0 };
}

/** Ce qui manque pour rédiger : un compte, une ligne éditoriale, du quota. */
export async function generationBlocker(db: Database, workspaceId: string, now: Date): Promise<GenerationBlocker | null> {
  const ws = encodeURIComponent(workspaceId);
  return asSystem(db, async (trx) => {
    const account = await trx.selectFrom('social_accounts').select('id').where('workspace_id', '=', workspaceId).where('status', 'in', [...WRITABLE_ACCOUNT_STATUSES]).limit(1).executeTakeFirst();
    if (account === undefined) {
      return { code: 'redaction_sans_compte', message: 'Connectez d’abord un compte LinkedIn : la rédaction écrit pour ce compte.', action: 'Connecter un compte', href: `/comptes/${ws}` };
    }
    const line = await trx.selectFrom('editorial_lines').select('id').where('workspace_id', '=', workspaceId).limit(1).executeTakeFirst();
    if (line === undefined) {
      return { code: 'redaction_sans_ligne', message: 'Préparez d’abord votre ligne éditoriale : l’IA s’en sert pour écrire sur votre métier.', action: 'Préparer ma ligne éditoriale', href: `/ligne/${ws}#proposer` };
    }
    const allowance = await allowanceForWorkspace(trx, workspaceId, now);
    if (allowance.posts.remaining === 0) {
      return { code: 'redaction_quota', message: allowance.reason ?? allowance.limitReason, action: 'Voir les formules', href: `/abonnement/${ws}` };
    }
    return null;
  });
}

export async function generationStatus(db: Database, userId: string, workspaceId: string, now: Date): Promise<GenerationStatus> {
  const role = await requireRole(db, userId, workspaceId);
  const blocker = await generationBlocker(db, workspaceId, now);
  const { allowance, spaces, kind } = await asSystem(db, async (trx) => {
    const current = await allowanceForWorkspace(trx, workspaceId, now);
    const org = await trx.selectFrom('organizations').select('kind').where('id', '=', current.orgId).executeTakeFirstOrThrow();
    const count = await trx.selectFrom('workspaces').select(sql<number>`count(*)::int`.as('n')).where('org_id', '=', current.orgId).executeTakeFirstOrThrow();
    return { allowance: current, spaces: count.n, kind: org.kind };
  });
  // Essai à plusieurs espaces : le plafond est commun. Seul le propriétaire le lit, les autres voient leur espace.
  // Le contact d'un client d'agence ne lit jamais la formule ni l'essai de l'agence.
  const orgWide = allowance.mode === 'trial' || allowance.mode === 'trial_over';
  const sharedQuota = orgWide && spaces > 1;
  const ownOnly = role !== 'owner' && (kind === 'agence' || sharedQuota);
  const quota = ownOnly ? { used: allowance.workspacePosts, limit: null, remaining: null } : { used: allowance.posts.used, limit: allowance.posts.limit, remaining: allowance.posts.remaining };
  // Le contact d'un client d'agence ne reçoit pas le motif de facturation de l'agence.
  const visibleBlocker =
    blocker?.code === 'redaction_quota' && role !== 'owner' && kind === 'agence' ? { ...blocker, message: PAUSED_BY_AGENCY, action: 'Voir le planning', href: `/planning/${encodeURIComponent(workspaceId)}` } : blocker;
  return asUser(db, userId, async (trx) => {
    const ws = await trx.selectFrom('workspaces').select(['auto_generation', 'generation_cron', 'generation_requested_at']).where('id', '=', workspaceId).executeTakeFirstOrThrow();
    const runs = await trx
      .selectFrom('generation_runs')
      .select(['id', 'kind', 'status', 'started_at', 'finished_at', 'report'])
      .where('workspace_id', '=', workspaceId)
      .where('kind', '=', 'weekly')
      .orderBy('started_at', 'desc')
      .limit(10)
      .execute();
    const progress = await generationProgress(trx, workspaceId, now);
    return {
      canLaunch: canManageContent(role),
      canConfigure: role === 'owner' || role === 'admin',
      autoGeneration: ws.auto_generation,
      cron: ws.generation_cron,
      requestedAt: ws.generation_requested_at,
      running: runs.some((r) => r.status === 'running'),
      phase: progress.phase,
      retryAt: progress.retryAt,
      postsInRun: progress.postsInRun,
      blocker: visibleBlocker,
      runs: runs.map(summarize),
      month: { countedPosts: allowance.workspacePosts },
      onTrial: allowance.mode === 'trial' && !ownOnly,
      quota,
      sharedQuota: sharedQuota && role === 'owner',
      sinceStart: ownOnly && orgWide,
    };
  });
}

/**
 * GEN-01, REC-04 : « Lancer la rédaction » ou « Réessayer » ; la tâche de fond la prend dans
 * les secondes qui suivent. Refusé, avec la raison, si la rédaction ne pourrait rien produire.
 */
export async function requestGeneration(db: Database, userId: string, workspaceId: string, now: Date): Promise<void> {
  const role = await requireRole(db, userId, workspaceId);
  if (!canManageContent(role)) throw new ForbiddenError('launchGeneration');
  const blocker = await generationBlocker(db, workspaceId, now);
  if (blocker !== null) {
    // Limite de l'agence atteinte après l'ouverture de la page : son client lit le motif neutre (X1-02).
    if (blocker.code === 'redaction_quota' && role !== 'owner') {
      const contact = await asSystem(db, async (trx) => isAgencyContactOfOrg(trx, userId, (await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow()).org_id));
      if (contact) throw new RefusedError('redaction_en_pause', PAUSED_BY_AGENCY);
    }
    throw new RefusedError(blocker.code, blocker.message);
  }
  await asUser(db, userId, async (trx) => {
    await trx.updateTable('workspaces').set({ generation_requested_at: now, generation_retry_at: null, generation_failures: 0 }).where('id', '=', workspaceId).execute();
    await audit(trx, { workspaceId, actorUserId: userId, action: 'redaction.demandee', entity: 'workspace', entityId: workspaceId, details: {}, at: now });
  });
}

/** Rédaction automatique et son échéance (propriétaire et administrateurs). */
export async function configureGeneration(db: Database, userId: string, workspaceId: string, settings: { auto: boolean; cron: string }, now: Date): Promise<void> {
  const role = await requireRole(db, userId, workspaceId);
  if (role !== 'owner' && role !== 'admin') throw new ForbiddenError('configureGeneration');
  const cron = settings.cron.trim().replace(/\s+/g, ' ');
  if (parseCron(cron) === null) throw new RefusedError('cron_invalide', 'Programmation invalide.');
  await asUser(db, userId, async (trx) => {
    await trx.updateTable('workspaces').set({ auto_generation: settings.auto, generation_cron: cron }).where('id', '=', workspaceId).execute();
    await audit(trx, { workspaceId, actorUserId: userId, action: 'redaction.programmee', entity: 'workspace', entityId: workspaceId, details: { auto: settings.auto, cron }, at: now });
  });
}

export interface RunDetail extends RunSummary {
  readonly weeks: readonly string[];
  /** Rapport de la rédaction, sans son coût ni le modèle utilisé. */
  readonly report: Record<string, unknown>;
}

export async function getGenerationRun(db: Database, userId: string, workspaceId: string, runId: string): Promise<RunDetail> {
  await requireRole(db, userId, workspaceId);
  return asUser(db, userId, async (trx) => {
    const row = await trx
      .selectFrom('generation_runs')
      .select(['id', 'kind', 'status', 'started_at', 'finished_at', 'report', 'weeks'])
      .where('id', '=', runId)
      .where('workspace_id', '=', workspaceId)
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundError('Rédaction');
    const { costUsd: _cost, model: _model, ...report } = (row.report ?? {}) as Record<string, unknown>;
    return { ...summarize(row), weeks: row.weeks, report };
  });
}

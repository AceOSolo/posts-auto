/**
 * Rédaction hebdomadaire (GEN-01 à GEN-06, PLA-04, REC-03, REC-04, décision 0005).
 *
 * 1. Une seule rédaction en cours par espace (bail en base) ; une rédaction interrompue
 *    est déclarée en échec quand son bail expire, et la suivante repart de l'état de la base.
 *    Après un échec, un nouvel essai est programmé à intervalles croissants ; les créneaux
 *    déjà rédigés restent acquis.
 * 2. Le code affecte les sujets aux créneaux (allocateSubjects) ; l'IA rédige chaque post,
 *    un second passage le vérifie (writePost).
 * 3. Chaque post est déposé « à valider » avec son origine ; un post remplacé (GEN-03)
 *    libère son créneau et son sujet repart en réserve.
 * 4. Le rapport (sujets non placés, corrections, consignes cachées, coût) est enregistré,
 *    et l'équipe est prévenue.
 */
import { ModelError, PROMPT_VERSION, type PostBrief, type TextModel, type UsageRecord, extractLinks, renderBrief, suggestPoll, writePost } from '@posts-auto/ai';
import { type Assignment, type Subject, allocateSubjects, isoWeekNumber, lastCronOccurrence, parseCron } from '@posts-auto/core';
import { type Database, type Tx, asSystem, weekStartOf } from '@posts-auto/db';
import { AI_HOLD_MINUTES, type Allowance, type PostPoll, allowanceForWorkspace, cleanPoll, workspaceMayUseAi, workspaceNotSuspended } from '@posts-auto/services';
import type { ImageGenerator } from '@posts-auto/visuals';
import type { MediaStore } from '../media/media-store.ts';
import { notify } from '../notifications/recipients.ts';
import { type CanvaRenderer, storeVisual } from '../visuals/prepare.ts';
import { type VisualSummary, openVisualSession, photoPlan, tryPrepareVisual } from '../visuals/session.ts';
import { activeAiHold } from './ai-guard.ts';
import { BoundedDispatcher } from './dispatcher.ts';
import { type AccountData, type GenerationData, loadGenerationData, subjectKey } from './load.ts';
import { materializeRecurringEvents } from './recurring-events.ts';
import { accountContext, dayLabel, insertGeneratedPost, markContentPristine, recordUsage, slotLabel } from './store.ts';

export interface GenerationDeps {
  readonly db: Database;
  readonly model: TextModel;
  readonly clock?: () => Date;
  /** Conversion du coût en euros (AI_USD_TO_EUR). */
  readonly usdToEur?: number;
  /** Rédactions de posts menées en parallèle dans un espace. */
  readonly concurrency?: number;
  /** Stockage des images : sans lui, les posts sont déposés sans visuel (1c). */
  readonly media?: MediaStore;
  /** Générateur d'images (VIS-05) ; sans lui, photo de la médiathèque ou visuel texte. */
  readonly images?: ImageGenerator | null;
  /** VIS-07 : rendu des modèles de marque Canva. */
  readonly canva?: CanvaRenderer | null;
  /** Espaces rédigés de front (les appels à l'IA restent bornés par le modèle). */
  readonly workspaceConcurrency?: number;
}

/** Durée du bail d'une rédaction, prolongé tant que le processus travaille. */
export const GENERATION_LEASE_MINUTES = 10;
const LEASE_RENEWAL_MS = 2 * 60_000;
/** Après 3 échecs de suite du fournisseur, la rédaction s'arrête : un nouvel essai est programmé. */
const MAX_CONSECUTIVE_PROVIDER_ERRORS = 3;
/** Délais des nouveaux essais automatiques après un échec ; ensuite, il reste « Réessayer ». */
export const GENERATION_RETRY_MINUTES = [2, 10, 30, 120, 360] as const;
/** Espaces rédigés de front par défaut. */
export const DEFAULT_WORKSPACE_CONCURRENCY = 4;

export interface PostReport {
  readonly postId: string;
  readonly accountId: string;
  readonly accountName: string;
  readonly origin: string;
  readonly subject: string;
  readonly at: string;
  readonly replaced: string | null;
  readonly corrected: readonly string[];
  readonly remaining: readonly string[];
  readonly warnings: readonly string[];
  /** M2 : tournures « IA » de la première version, pour mesurer le taux de réécriture de style. */
  readonly styleFound?: readonly string[];
  readonly suspiciousInstructions: readonly string[];
  /** Visuel du post (1c) ; absent quand les visuels ne sont pas activés. */
  readonly visual?: VisualSummary;
  /** M4 : le post arrive en sondage, proposé d'office (au plus un par mois et par compte). */
  readonly poll?: true;
}

/** M4 : au plus un sondage proposé d'office par compte sur cette durée. */
export const AUTO_POLL_EVERY_DAYS = 30;

/**
 * M4 : comptes à qui proposer un sondage cette semaine, et le post où l'essayer. Seuls les
 * comptes publiés par l'API (un scénario Make ou la publication à la main ne passent pas de
 * sondage), sans sondage depuis 30 jours. Un post prévu avec une photo la garde.
 */
async function autoPollTargets(db: Database, assignments: readonly Assignment[], withPhoto: ReadonlyMap<Assignment, boolean>, now: Date): Promise<Set<Assignment>> {
  const accountIds = [...new Set(assignments.map((a) => a.accountId))];
  if (accountIds.length === 0) return new Set();
  const eligible = await asSystem(db, (trx) =>
    trx
      .selectFrom('social_accounts as a')
      .select('a.id')
      .where('a.id', 'in', accountIds)
      .where('a.publish_mode', '=', 'auto')
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('posts as p')
              .select('p.id')
              .whereRef('p.account_id', '=', 'a.id')
              .where('p.poll', 'is not', null)
              .where('p.created_at', '>', new Date(now.getTime() - AUTO_POLL_EVERY_DAYS * 86_400_000)),
          ),
        ),
      )
      .execute(),
  );
  const targets = new Set<Assignment>();
  for (const { id } of eligible) {
    const mine = assignments.filter((a) => a.accountId === id).sort((a, b) => a.at.getTime() - b.at.getTime());
    const target = mine.find((a) => withPhoto.get(a) !== true) ?? mine[0];
    if (target !== undefined) targets.add(target);
  }
  return targets;
}

/** Le sondage proposé, s'il tient dans les limites de LinkedIn ; sinon rien (le post part tel quel). */
async function tryAutoPoll(model: TextModel, context: string, body: string): Promise<{ poll: PostPoll | null; call: UsageRecord | null }> {
  try {
    const { suggestion, call } = await suggestPoll(model, { context, body });
    if (suggestion === null) return { poll: null, call };
    // Une réponse trop longue est écartée plutôt que coupée au milieu d'un mot.
    const options = suggestion.options.filter((o) => o !== '' && o.length <= 30).slice(0, 4);
    try {
      return { poll: cleanPoll({ question: suggestion.question.slice(0, 140), options, duration: 'SEVEN_DAYS' }), call };
    } catch {
      return { poll: null, call };
    }
  } catch (error) {
    // Une panne du fournisseur arrête la passe comme pour la rédaction ; une réponse illisible, non.
    if (error instanceof ModelError && error.suspendsTasks) throw error;
    return { poll: null, call: null };
  }
}

export interface RunReport {
  readonly weeks: readonly string[];
  readonly posts: readonly PostReport[];
  readonly unplaced: readonly { readonly kind: string; readonly label: string; readonly accountName: string | null; readonly weekStart: string | null; readonly reason: string }[];
  readonly errors: readonly { readonly accountName: string; readonly subject: string; readonly message: string }[];
  readonly costUsd: number;
  readonly model: string;
}

export interface WeeklyOutcome {
  readonly workspaceId: string;
  readonly runId: string | null;
  readonly skipped?: 'deja_en_cours';
  readonly created: number;
  readonly replaced: number;
  readonly unplaced: number;
  readonly errors: number;
}

function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const e = error as { code?: string; constraint?: string };
  return e?.code === '23505' && (constraint === undefined || e.constraint === constraint);
}

/** Ouvre la rédaction ; `null` si une autre est en cours (bail encore valide). */
async function openRun(db: Database, workspaceId: string, weeks: readonly string[], triggeredBy: string | null, model: TextModel, promptVersion: string, now: Date): Promise<string | null> {
  await asSystem(db, (trx) =>
    trx
      .updateTable('generation_runs')
      .set({ status: 'failed', finished_at: now, error: 'Interrompue : reprise par une nouvelle rédaction.' })
      .where('workspace_id', '=', workspaceId)
      .where('kind', '=', 'weekly')
      .where('status', '=', 'running')
      .where('lease_until', '<', now)
      .execute(),
  );
  // Transaction à part : une violation d'unicité annule la transaction qui la subit.
  try {
    return await asSystem(db, async (trx) => {
      const row = await trx
        .insertInto('generation_runs')
        .values({
          workspace_id: workspaceId,
          kind: 'weekly',
          weeks: [...weeks],
          status: 'running',
          lease_until: new Date(now.getTime() + GENERATION_LEASE_MINUTES * 60_000),
          started_at: now,
          model: model.model,
          prompt_version: promptVersion,
          triggered_by: triggeredBy,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx.updateTable('workspaces').set({ generation_requested_at: null }).where('id', '=', workspaceId).execute();
      return row.id;
    });
  } catch (error) {
    if (isUniqueViolation(error, 'generation_runs_one_weekly_idx')) return null;
    throw error;
  }
}

function originLabel(assignment: Assignment): string {
  const subject = assignment.subject;
  if (subject === null) return 'sujet choisi par l’IA, faute d’autre matière cette semaine';
  switch (subject.kind) {
    case 'planning_cell':
      return `case du planning, semaine ${isoWeekNumber(subject.weekStart)}`;
    case 'event':
      return 'relais d’un événement du planning';
    case 'idea':
      return subject.origin === 'team' ? 'idée proposée par l’équipe' : 'réserve : sujet mis de côté lors d’une rédaction précédente';
    case 'bank':
      return 'banque de sujets du compte';
  }
}

function deadlineLabel(subject: Subject | null): string | null {
  if (subject?.kind === 'event') return `avant l’événement du ${dayLabel(subject.startsOn)}`;
  if (subject?.kind === 'idea' && subject.eventOn !== null) return `avant l’événement du ${dayLabel(subject.eventOn)}`;
  return null;
}

/**
 * GEN-03 : remplace le post « à valider » et met son sujet en réserve (IDE-02). Rend `false`
 * si le post n'est plus remplaçable (validé, corrigé, refusé entre-temps).
 */
async function replacePost(trx: Tx, postId: string, accountId: string, now: Date): Promise<boolean> {
  const old = await trx
    .selectFrom('posts')
    .select(['id', 'workspace_id', 'status', 'origin', 'idea_id', 'source_note'])
    .where('id', '=', postId)
    .forUpdate()
    .executeTakeFirst();
  const edited = await trx
    .selectFrom('post_versions')
    .select('id')
    .where('post_id', '=', postId)
    .where((w) => w.or([w('author_kind', '=', 'user'), w('author_user_id', 'is not', null)]))
    .executeTakeFirst();
  if (old === undefined || old.status !== 'a_valider' || edited !== undefined) return false;
  await trx.updateTable('posts').set({ status: 'remplace' }).where('id', '=', postId).execute();
  await trx
    .insertInto('post_status_history')
    .values({ workspace_id: old.workspace_id, post_id: postId, from_status: 'a_valider', to_status: 'remplace', actor_kind: 'system', reason: 'Remplacé par un sujet prioritaire apparu depuis sa rédaction (GEN-03)', at: now })
    .execute();
  const date = now.toISOString().slice(0, 10);
  if (old.idea_id !== null) {
    await trx.updateTable('ideas').set({ status: 'kept', followup: `Post remplacé le ${date} par un sujet prioritaire : l’idée sera reprise lors d’une prochaine rédaction.` }).where('id', '=', old.idea_id).execute();
  } else if (old.origin === 'ai_idea' || old.origin === 'external_source') {
    const reserve = await trx
      .insertInto('ideas')
      .values({
        workspace_id: old.workspace_id,
        title: (old.source_note ?? 'Sujet mis en réserve').slice(0, 300),
        origin: 'ai_reserve',
        from_post_id: postId,
        followup: `Mis en réserve le ${date} : remplacé par un sujet prioritaire.`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx.insertInto('idea_accounts').values({ idea_id: reserve.id, account_id: accountId, workspace_id: old.workspace_id }).execute();
  }
  // Ligne de banque ou case : le sujet redevient libre et sera repris à son rang.
  return true;
}

async function heartbeat(db: Database, runId: string, now: Date): Promise<void> {
  await asSystem(db, (trx) =>
    trx.updateTable('generation_runs').set({ lease_until: new Date(now.getTime() + GENERATION_LEASE_MINUTES * 60_000) }).where('id', '=', runId).where('status', '=', 'running').execute(),
  );
}

/** Message d'un post non rédigé, tel que le client le lit dans son rapport. */
function clientErrorMessage(error: unknown): string {
  if (isUniqueViolation(error, 'posts_one_per_slot_idx')) return 'Créneau pris entre-temps : sujet repris à la prochaine rédaction.';
  if (error instanceof ModelError && error.code === 'refused') return 'L’IA n’a pas pu traiter ce sujet : reformulez-le ou choisissez-en un autre.';
  return WILL_RETRY_MESSAGE;
}

const WILL_RETRY_MESSAGE = 'L’IA n’a pas pu rédiger ce post : il sera repris automatiquement.';
const NO_RETRY_MESSAGE = 'L’IA n’a pas pu rédiger ce post. Relancez la rédaction depuis la page Rédaction : vos sujets sont conservés.';

/** Le premier post à partir, celui à valider en premier. */
function firstPostOf(report: RunReport): string | null {
  return [...report.posts].sort((a, b) => a.at.localeCompare(b.at))[0]?.postId ?? null;
}

/** Abonné avec un vrai plafond : l'alerte de quota (FAC-04) prévient déjà par e-mail, une fois par période. */
const quotaAlertCovers = (allowance: Allowance) => allowance.mode === 'subscribed' && (allowance.posts.limit ?? 0) > 0;

/** Le dernier e-mail de fin de rédaction annonçait déjà ce blocage : rien n'a été rédigé depuis. */
async function quotaStopAlreadyEmailed(trx: Tx, workspaceId: string): Promise<boolean> {
  const last = await trx
    .selectFrom('notifications')
    .select('payload')
    .where('workspace_id', '=', workspaceId)
    .where('kind', '=', 'generation_terminee')
    .where('channel', '=', 'email')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return (last?.payload as { quotaStopped?: unknown } | undefined)?.quotaStopped === true;
}

/** Titulaire et délégués qui peuvent réellement valider : un lecteur coché comme délégué ne décide pas. */
async function activeDeciders(trx: Tx, accountId: string): Promise<string[]> {
  const account = await trx.selectFrom('social_accounts').select('holder_user_id').where('id', '=', accountId).executeTakeFirst();
  const delegates = await trx
    .selectFrom('account_delegates as d')
    .innerJoin('workspace_members as m', (join) => join.onRef('m.user_id', '=', 'd.user_id').onRef('m.workspace_id', '=', 'd.workspace_id'))
    .select('d.user_id')
    .where('d.account_id', '=', accountId)
    .where('m.role', '<>', 'viewer')
    .execute();
  return [...new Set([account?.holder_user_id, ...delegates.map((d) => d.user_id)].filter((id): id is string => typeof id === 'string'))];
}

/**
 * Ceux qui décident des posts de cette rédaction et n'ont encore reçu aucune annonce de posts prêts
 * dans cet espace, avec le premier post qui les concerne.
 */
async function decidersNeverTold(trx: Tx, workspaceId: string, report: RunReport): Promise<Map<string, string | null>> {
  const byAccount = new Map(await Promise.all([...new Set(report.posts.map((post) => post.accountId))].map(async (accountId) => [accountId, await activeDeciders(trx, accountId)] as const)));
  const people = [...new Set([...byAccount.values()].flat())];
  if (people.length === 0) return new Map();
  const told = await trx
    .selectFrom('notifications')
    .select('user_id')
    .distinct()
    .where('workspace_id', '=', workspaceId)
    .where('user_id', 'in', people)
    .where('kind', 'in', ['posts_prets', 'generation_terminee'])
    .execute();
  const known = new Set(told.map((row) => row.user_id));
  return new Map(people.filter((id) => !known.has(id)).map((id) => [id, firstPostOf({ ...report, posts: report.posts.filter((post) => byAccount.get(post.accountId)?.includes(id)) })]));
}

/** Destinataires : titulaires et délégués des comptes servis ; équipe de rédaction (admins, éditeurs, propriétaires). */
async function notifyTeam(
  trx: Tx,
  workspaceId: string,
  report: RunReport,
  runId: string,
  accountIds: readonly string[],
  outcome: { readonly failed: boolean; readonly first: boolean; readonly reason: string | null; readonly quotaStopped: boolean; readonly channels: readonly ('email' | 'in_app')[] },
): Promise<void> {
  // Y1-02 : qui décide pour la première fois reçoit un e-mail, quel que soit son rôle. Lu avant
  // l'annonce ci-dessous, qui compterait sinon comme déjà faite.
  const newDeciders = report.posts.length > 0 ? await decidersNeverTold(trx, workspaceId, report) : new Map<string, string | null>();
  if (accountIds.length > 0) {
    const holders = await trx.selectFrom('social_accounts').select('holder_user_id').where('id', 'in', [...accountIds]).execute();
    const delegates = await trx.selectFrom('account_delegates').select('user_id').where('account_id', 'in', [...accountIds]).execute();
    const people = [...new Set([...holders.map((h) => h.holder_user_id), ...delegates.map((d) => d.user_id)].filter((id): id is string => id !== null))];
    // Le récapitulatif du lundi (VAL-05) fait office d'e-mail : ici, l'application seulement.
    await notify(trx, people, workspaceId, 'posts_prets', { workspaceId, count: report.posts.length }, ['in_app']);
  }
  const team = await trx
    .selectFrom('workspace_members')
    .select('user_id')
    .where('workspace_id', '=', workspaceId)
    .where('role', 'in', ['admin', 'editor'])
    .execute();
  const owners = await trx
    .selectFrom('org_members as o')
    .innerJoin('workspaces as w', 'w.org_id', 'o.org_id')
    .select('o.user_id')
    .where('w.id', '=', workspaceId)
    .where('o.role', '=', 'owner')
    .execute();
  const editors = [...new Set([...team, ...owners].map((r) => r.user_id))];
  const payload = {
    workspaceId,
    runId,
    created: report.posts.length,
    withMarkers: report.posts.filter((p) => p.remaining.length > 0).length,
    unplaced: report.unplaced.length,
    suspicious: report.posts.reduce((n, p) => n + p.suspiciousInstructions.length, 0),
    errors: report.errors.length,
    ...(outcome.failed && { failed: true }),
    ...(outcome.first && report.posts.length > 0 && { first: true, firstPostId: firstPostOf(report) }),
    ...(report.posts.length === 0 && outcome.reason !== null && { reason: outcome.reason }),
    ...(outcome.quotaStopped && { quotaStopped: true }),
  };
  // Y1-02 : l'e-mail « votre premier post est prêt », une fois par personne qui décide.
  const tellNewDeciders = async () => {
    for (const [id, firstPostId] of newDeciders) await notify(trx, [id], workspaceId, 'generation_terminee', { ...payload, first: true, firstPostId }, ['email', 'in_app']);
  };
  if (!(outcome.first && report.posts.length > 0)) {
    await notify(trx, editors.filter((id) => !newDeciders.has(id)), workspaceId, 'generation_terminee', payload, outcome.channels);
    await tellNewDeciders();
    return;
  }
  // X2-06 : première rédaction. Celui qui décide est invité à valider ses posts ; celui qui prépare
  // apprend qui doit le faire.
  const decidersByAccount = new Map(await Promise.all([...new Set(report.posts.map((post) => post.accountId))].map(async (accountId) => [accountId, await activeDeciders(trx, accountId)] as const)));
  const allDeciders = [...new Set([...decidersByAccount.values()].flat())];
  const preparers = editors.filter((id) => !allDeciders.includes(id));
  await tellNewDeciders();
  // Déjà prévenu d'une rédaction précédente : l'e-mail d'équipe habituel, sans « premier post ».
  for (const id of editors.filter((editor) => allDeciders.includes(editor) && !newDeciders.has(editor))) {
    const own = report.posts.filter((post) => decidersByAccount.get(post.accountId)?.includes(id));
    await notify(trx, [id], workspaceId, 'generation_terminee', { ...payload, firstPostId: firstPostOf({ ...report, posts: own }) }, outcome.channels);
  }
  if (preparers.length > 0) {
    const people = allDeciders.length === 0 ? [] : await trx.selectFrom('users').select(['full_name', 'email']).where('id', 'in', allDeciders).orderBy('full_name').execute();
    await notify(trx, preparers, workspaceId, 'generation_terminee', { ...payload, preparer: true, waitingFor: people.map((person) => person.full_name ?? person.email) }, outcome.channels);
  }
}

/** Exécute une tâche par élément, `limit` à la fois. */
async function pool<T>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await work(items[index] as T, index);
    }
  });
  await Promise.all(runners);
}

export async function runWeeklyGeneration(deps: GenerationDeps, workspaceId: string, options: { triggeredBy?: string | null } = {}): Promise<WeeklyOutcome> {
  const { db, model } = deps;
  const clock = deps.clock ?? (() => new Date());
  const now = clock();
  // EDI-08 : occurrences à venir des rendez-vous récurrents, relayées comme des événements.
  await materializeRecurringEvents(db, now, workspaceId);
  const data: GenerationData = await asSystem(db, (trx) => loadGenerationData(trx, workspaceId, now));
  // Première rédaction annoncée à l'espace : aucun message de fin de rédaction n'est encore parti.
  const first = (await asSystem(db, (trx) => trx.selectFrom('notifications').select('id').where('workspace_id', '=', workspaceId).where('kind', '=', 'generation_terminee').limit(1).executeTakeFirst())) === undefined;
  const runId = await openRun(db, workspaceId, data.weeks, options.triggeredBy ?? null, model, PROMPT_VERSION, now);
  if (runId === null) return { workspaceId, runId: null, skipped: 'deja_en_cours', created: 0, replaced: 0, unplaced: 0, errors: 0 };
  // Le bail court tant que le processus vit : s'il disparaît, l'espace est libéré en quelques minutes.
  const renewal = setInterval(() => void heartbeat(db, runId, clock()).catch(() => {}), LEASE_RENEWAL_MS);
  renewal.unref();
  try {
    return await writeRun(deps, workspaceId, data, runId, first, now, clock);
  } catch (error) {
    // Une panne imprévue (base, stockage) ne laisse jamais la rédaction « en cours » ni sans relance.
    await closeCrashedRun(db, workspaceId, runId, error, clock());
    throw error;
  } finally {
    clearInterval(renewal);
  }
}

async function closeCrashedRun(db: Database, workspaceId: string, runId: string, error: unknown, now: Date): Promise<void> {
  await asSystem(db, async (trx) => {
    await trx
      .updateTable('generation_runs')
      .set({ status: 'failed', finished_at: now, lease_until: null, error: error instanceof Error ? error.message : String(error) })
      .where('id', '=', runId)
      .where('status', '=', 'running')
      .execute();
    const workspace = await trx.selectFrom('workspaces').select('generation_failures').where('id', '=', workspaceId).forUpdate().executeTakeFirstOrThrow();
    const retry = nextRetry(workspace.generation_failures, { held: false, retryable: true }, now);
    await trx.updateTable('workspaces').set({ generation_retry_at: retry.at, generation_failures: retry.failures }).where('id', '=', workspaceId).execute();
  });
}

async function writeRun(deps: GenerationDeps, workspaceId: string, data: GenerationData, runId: string, first: boolean, now: Date, clock: () => Date): Promise<WeeklyOutcome> {
  const { db, model } = deps;
  const { settings, editorial } = data;
  const rules = editorial.rules;
  const accounts = new Map<string, AccountData>(data.accounts.map((a) => [a.profile.accountId, a]));
  const nameOf = (id: string | null) => (id === null ? null : (accounts.get(id)?.profile.displayName ?? 'Compte'));
  const allocation = allocateSubjects({
    now,
    weeks: data.weeks,
    accounts: data.accounts.map((a) => ({ id: a.profile.accountId, postsPerWeek: a.profile.postsPerWeek, optionalPerWeek: a.profile.optionalPerWeek, usualSlots: a.profile.usualSlots })),
    subjects: data.subjects,
    windowPosts: data.windowPosts,
    slots: { calendar: settings.calendar, rules: settings.slotRules, occupied: [...data.occupied] },
  });

  // ONB-06, FAC-04, FAC-06 : essai (10 posts), quota de la formule sur la période, impayé.
  // Les premiers créneaux sont servis ; les autres sujets sont signalés au rapport.
  const allowance = await asSystem(db, (trx) => allowanceForWorkspace(trx, workspaceId, now));
  const allowed = allowance.posts.remaining;
  const kept = new Set(allowed === null ? allocation.assignments : [...allocation.assignments].sort((a, b) => a.at.getTime() - b.at.getTime()).slice(0, allowed));
  const assignments = allocation.assignments.filter((a) => kept.has(a));
  const cutByTrial = allocation.assignments.filter((a) => !kept.has(a));

  const contexts = new Map<string, string>();
  const written: { postId: string; text: string }[] = [];
  const posts: PostReport[] = [];
  const errors: { accountName: string; subject: string; message: string }[] = [];
  let costUsd = 0;
  let consecutiveProviderErrors = 0;
  let aborted: string | null = null;
  /** Plafond de dépenses ou clé refusée : cet échec ne consomme aucun essai, tout repartira. */
  let held = false;
  /** Erreurs qu'un nouvel essai peut corriger. */
  let retryableErrors = 0;
  // 1c : visuels préparés avec chaque post ; alternance photo / texte décidée d'avance, compte par compte.
  const visuals = await openVisualSession(deps, workspaceId, [...new Set(assignments.map((a) => a.accountId))], now);
  const withPhoto = visuals === null ? new Map<Assignment, boolean>() : photoPlan(visuals, assignments);
  const pollTargets = await autoPollTargets(db, assignments, withPhoto, now);
  // GEN-09 : chaque créneau laissé au choix de l'IA reçoit un article de veille différent, qu'elle peut reprendre.
  const freeSlots = assignments.filter((a) => a.subject === null);
  const articleFor = new Map(freeSlots.flatMap((a, i) => (data.articles[i] ? [[a, data.articles[i]] as const] : [])));

  await pool(assignments, deps.concurrency ?? 3, async (assignment) => {
    if (aborted !== null) return;
    const account = accounts.get(assignment.accountId);
    if (account === undefined) return;
    const info = assignment.subject === null ? null : data.subjectInfo.get(subjectKey(assignment.subject));
    const article = articleFor.get(assignment) ?? null;
    const articleDocId = article === null ? null : `article-${article.id.slice(0, 8)}`;
    const sameSubject =
      assignment.subject === null
        ? []
        : assignments
            .filter((other) => other !== assignment && other.subject !== null && subjectKey(other.subject) === subjectKey(assignment.subject as Subject))
            .map((other) => nameOf(other.accountId) ?? 'Compte');
    const brief: PostBrief = {
      scheduledAtLabel: slotLabel(assignment.at, settings.calendar.timeZone),
      originLabel:
        article === null
          ? originLabel(assignment)
          : `${originLabel(assignment)} ; un article de veille est proposé : s’il est utile à ce compte, tu peux en tirer le post en citant son lien en fin de texte et en indiquant « ${articleDocId} » dans sourcesUsed`,
      subject: info?.title ?? null,
      documents:
        article === null
          ? (info?.documents ?? [])
          : [{ type: 'article', id: articleDocId as string, title: article.title, link: article.link, content: [`${article.title} (source : ${article.sourceLabel})`, article.summary].filter(Boolean).join('\n') }],
      links: info?.links ?? [],
      deadlineLabel: deadlineLabel(assignment.subject),
      otherAccountsOnSubject: sameSubject,
    };
    // GEN-13 : liens citables. Le texte d'un article externe n'en apporte aucun, seule son adresse compte.
    const allowedLinks = [...brief.links, ...brief.documents.flatMap((d) => [...(d.link ? [d.link] : []), ...(d.type === 'article' ? [] : extractLinks(d.content))])];
    let context = contexts.get(assignment.accountId);
    if (context === undefined) {
      context = accountContext(settings.name, editorial, rules, data.offer, account);
      contexts.set(assignment.accountId, context);
    }
    const subjectLabel = info?.title ?? 'sujet au choix de l’IA';
    try {
      const outcome = await writePost(model, {
        context,
        task: renderBrief(brief),
        purpose: 'write',
        rules,
        bannedPhrases: editorial.bannedPhrases,
        externalContents: brief.documents.map((d) => d.content),
        otherPosts: [...data.otherPosts, ...written],
        allowedLinks,
        ownWriting: account.ownWriting ?? [],
      });
      consecutiveProviderErrors = 0;
      const usedArticle = article !== null && outcome.report.sourcesUsed.includes(articleDocId as string) ? article : null;
      const origin = usedArticle === null ? assignment.origin : 'external_source';
      const summary = usedArticle?.title ?? info?.title ?? outcome.summary;
      // M4 : un sondage remplace le visuel ; le visuel n'est donc préparé que sans sondage.
      const autoPoll = pollTargets.has(assignment) ? await tryAutoPoll(model, context, outcome.body) : { poll: null, call: null };
      const visual =
        visuals === null || autoPoll.poll !== null
          ? null
          : await tryPrepareVisual(visuals, { accountId: assignment.accountId, postText: outcome.body, summary, withPhoto: withPhoto.get(assignment) ?? false });
      const stored = await asSystem(db, async (trx) => {
        if (assignment.replacesPostId !== null && !(await replacePost(trx, assignment.replacesPostId, assignment.accountId, now))) return null;
        const postId = await insertGeneratedPost(
          trx,
          {
            workspaceId,
            accountId: assignment.accountId,
            weekStart: weekStartOf(assignment.at, settings.calendar),
            at: assignment.at,
            mustPublishBy: assignment.mustPublishBy,
            isOptional: assignment.isOptional,
            origin,
            source: info?.source ?? {},
            runId,
            body: outcome.body,
            summary,
            reason: `Rédigé par l’IA (${usedArticle === null ? originLabel(assignment) : `article de veille « ${usedArticle.title} »`})`,
            // L'origine dépend de ce que le modèle déclare ; ce drapeau, non.
            needsHumanReview: article !== null || outcome.report.suspiciousInstructions.length > 0,
          },
          now,
        );
        if (usedArticle !== null) await trx.updateTable('source_items').set({ used_post_id: postId }).where('id', '=', usedArticle.id).execute();
        if (assignment.subject?.kind === 'idea') {
          await trx
            .updateTable('ideas')
            .set({ status: 'used', followup: `Post rédigé pour ${account.profile.displayName ?? 'le compte'}, ${brief.scheduledAtLabel}.` })
            .where('id', '=', assignment.subject.id)
            .execute();
        }
        if (autoPoll.poll !== null) await trx.updateTable('posts').set({ poll: JSON.stringify(autoPoll.poll) }).where('id', '=', postId).execute();
        const calls = autoPoll.call === null ? outcome.calls : [...outcome.calls, autoPoll.call];
        let cost = await recordUsage(trx, { workspaceId, accountId: assignment.accountId, runId, postId, calls, usdToEur: deps.usdToEur ?? 0.86, countsInQuota: true }, now);
        if (visual?.prepared) {
          cost += await storeVisual(trx, visual.prepared, { workspaceId, accountId: assignment.accountId, postId, runId, usdToEur: deps.usdToEur ?? 0.86 }, now);
        }
        await markContentPristine(trx, postId);
        return { postId, cost };
      });
      if (stored === null) {
        errors.push({ accountName: nameOf(assignment.accountId) ?? 'Compte', subject: subjectLabel, message: 'Remplacement annulé : le post en place a été validé ou corrigé entre-temps.' });
        return;
      }
      costUsd += stored.cost;
      written.push({ postId: stored.postId, text: outcome.body });
      posts.push({
        postId: stored.postId,
        accountId: assignment.accountId,
        accountName: nameOf(assignment.accountId) ?? 'Compte',
        origin,
        subject: summary,
        at: assignment.at.toISOString(),
        replaced: assignment.replacesPostId,
        corrected: outcome.report.corrected,
        remaining: outcome.report.remaining,
        warnings: outcome.report.warnings,
        ...(outcome.report.styleFound.length > 0 && { styleFound: outcome.report.styleFound }),
        suspiciousInstructions: outcome.report.suspiciousInstructions,
        ...(visual !== null && { visual: visual.summary }),
        ...(autoPoll.poll !== null && { poll: true as const }),
      });
      await heartbeat(db, runId, clock());
    } catch (error) {
      if (error instanceof ModelError && error.suspendsTasks) {
        held = true;
        aborted = error.message;
      } else {
        // Seule une vraie indisponibilité arrête la passe : une réponse coupée ne concerne qu'un post.
        if (error instanceof ModelError && error.code === 'unavailable') {
          consecutiveProviderErrors += 1;
          if (consecutiveProviderErrors >= MAX_CONSECUTIVE_PROVIDER_ERRORS) aborted = error.message;
        }
        if (!(error instanceof ModelError) || error.retryable) retryableErrors += 1;
      }
      errors.push({ accountName: nameOf(assignment.accountId) ?? 'Compte', subject: subjectLabel, message: clientErrorMessage(error) });
    }
  });

  // Le rapport ne promet une reprise que si un nouvel essai est réellement programmé.
  const finishedAt = clock();
  const failures = await asSystem(db, async (trx) => (await trx.selectFrom('workspaces').select('generation_failures').where('id', '=', workspaceId).executeTakeFirstOrThrow()).generation_failures);
  const willRetry = nextRetry(failures, { held, retryable: retryableErrors > 0 }, finishedAt).at !== null;
  const clientErrors = willRetry ? errors : errors.map((e) => (e.message === WILL_RETRY_MESSAGE ? { ...e, message: NO_RETRY_MESSAGE } : e));

  const report: RunReport = {
    weeks: data.weeks,
    posts,
    unplaced: [
      ...allocation.unplaced.map((u) => ({
        kind: u.subject?.kind ?? 'rythme',
        label: u.subject === null ? 'Créneau du rythme du compte' : (data.subjectInfo.get(subjectKey(u.subject))?.title ?? ''),
        accountName: nameOf(u.accountId),
        weekStart: u.weekStart,
        reason: u.reason,
      })),
      ...cutByTrial.map((a) => ({
        kind: a.subject?.kind ?? 'rythme',
        label: a.subject === null ? 'Créneau du rythme du compte' : (data.subjectInfo.get(subjectKey(a.subject))?.title ?? ''),
        accountName: nameOf(a.accountId),
        weekStart: weekStartOf(a.at, settings.calendar),
        reason: allowance.memberReason,
      })),
    ],
    errors: clientErrors,
    costUsd: Math.round(costUsd * 1e6) / 1e6,
    model: model.model,
  };
  // Aucun post alors qu'il y a eu des erreurs : c'est un échec, jamais une rédaction « terminée ».
  const failed = aborted !== null || (posts.length === 0 && errors.length > 0);
  await asSystem(db, async (trx) => {
    await trx
      .updateTable('generation_runs')
      .set({ status: failed ? 'failed' : 'done', finished_at: finishedAt, lease_until: null, report: JSON.stringify(report), error: aborted ?? (failed ? (clientErrors[0]?.message ?? 'Aucun post rédigé.') : null) })
      .where('id', '=', runId)
      .execute();
    const workspace = await trx.selectFrom('workspaces').select('generation_failures').where('id', '=', workspaceId).forUpdate().executeTakeFirstOrThrow();
    const retry = nextRetry(workspace.generation_failures, { held, retryable: retryableErrors > 0 }, finishedAt);
    await trx.updateTable('workspaces').set({ generation_retry_at: retry.at, generation_failures: retry.failures }).where('id', '=', workspaceId).execute();
    // Sans post et avec un essai programmé, l'écran suffit ; dès qu'un post est prêt, on prévient.
    if (retry.at !== null && posts.length === 0) return;
    if (posts.length === 0 && errors.length === 0 && report.unplaced.length === 0) return;
    const reason = report.unplaced.find((u) => u.reason)?.reason ?? null;
    // Quota déjà à zéro : des créneaux étaient à écrire et aucun n'a pu l'être. L'application le dit
    // à chaque passage ; l'e-mail ne part que si rien d'autre n'a déjà prévenu.
    const quotaStopped = allowed === 0 && cutByTrial.length > 0;
    const quiet = quotaStopped && (quotaAlertCovers(allowance) || (await quotaStopAlreadyEmailed(trx, workspaceId)));
    await notifyTeam(trx, workspaceId, report, runId, [...new Set(posts.map((p) => p.accountId))], {
      failed: retry.at === null && (failed || retry.exhausted),
      first,
      reason: quotaStopped ? allowance.memberReason : reason === null ? null : (UNPLACED_LABELS[reason] ?? reason),
      quotaStopped,
      channels: quiet ? ['in_app'] : ['email', 'in_app'],
    });
  });
  return { workspaceId, runId, created: posts.length, replaced: posts.filter((p) => p.replaced !== null).length, unplaced: report.unplaced.length, errors: errors.length };
}

const UNPLACED_LABELS: Readonly<Record<string, string>> = { no_slot: 'Aucun créneau libre sur la période.', account_inactive: 'Le compte est déconnecté ou en pause.' };

/** Prochain essai : une suspension de l'IA ne consomme aucun essai ; après le dernier, il reste « Réessayer ». */
function nextRetry(failures: number, outcome: { readonly held: boolean; readonly retryable: boolean }, at: Date): { at: Date | null; failures: number; exhausted: boolean } {
  if (outcome.held) return { at: new Date(at.getTime() + AI_HOLD_MINUTES * 60_000), failures, exhausted: false };
  if (!outcome.retryable) return { at: null, failures: 0, exhausted: false };
  const delay = GENERATION_RETRY_MINUTES[failures];
  if (delay === undefined) return { at: null, failures: 0, exhausted: true };
  return { at: new Date(at.getTime() + delay * 60_000), failures: failures + 1, exhausted: false };
}

/**
 * Une rédaction dont le processus a disparu (bail expiré) est déclarée en échec et reprise
 * au prochain passage, sans attendre l'échéance de la semaine suivante.
 */
export async function recoverInterruptedRuns(db: Database, now: Date): Promise<string[]> {
  return asSystem(db, async (trx) => {
    const stale = await trx
      .updateTable('generation_runs')
      .set({ status: 'failed', finished_at: now, error: 'Interrompue : reprise automatique.' })
      .where('kind', '=', 'weekly')
      .where('status', '=', 'running')
      .where('lease_until', '<', now)
      .returning('workspace_id')
      .execute();
    const ids = [...new Set(stale.map((r) => r.workspace_id))];
    for (const id of ids) {
      const workspace = await trx.selectFrom('workspaces').select('generation_failures').where('id', '=', id).forUpdate().executeTakeFirstOrThrow();
      const retry = nextRetry(workspace.generation_failures, { held: false, retryable: true }, now);
      await trx.updateTable('workspaces').set({ generation_retry_at: retry.at, generation_failures: retry.failures }).where('id', '=', id).execute();
    }
    return ids;
  });
}

/**
 * Espaces dont la rédaction est due, les plus urgents d'abord : une première rédaction, une
 * demande de l'application, un nouvel essai programmé, puis l'échéance de `generation_cron`
 * passée sans rédaction depuis (si la rédaction automatique est activée). Un espace dont la
 * rédaction est en cours n'est pas dû.
 */
export async function dueWorkspaces(db: Database, now: Date): Promise<string[]> {
  const rows = await asSystem(db, (trx) =>
    trx
      .selectFrom('workspaces as w')
      .select((eb) => [
        'w.id',
        'w.timezone',
        'w.generation_cron',
        'w.auto_generation',
        'w.generation_requested_at',
        'w.generation_retry_at',
        eb
          .selectFrom('generation_runs as r')
          .select((sub) => sub.fn.max('r.started_at').as('last'))
          .whereRef('r.workspace_id', '=', 'w.id')
          .where('r.kind', '=', 'weekly')
          .as('last_run'),
        eb.exists(eb.selectFrom('generation_runs as d').select('d.id').whereRef('d.workspace_id', '=', 'w.id').where('d.kind', '=', 'weekly').where('d.status', '=', 'done')).as('has_done'),
        eb
          .exists(eb.selectFrom('generation_runs as c').select('c.id').whereRef('c.workspace_id', '=', 'w.id').where('c.kind', '=', 'weekly').where('c.status', '=', 'running').where('c.lease_until', '>=', now))
          .as('is_running'),
      ])
      .where('w.status', '=', 'active')
      .where(workspaceNotSuspended('w.id'))
      // Essai terminé, résiliation, impayé : pas de rédaction, donc pas d'e-mail « sans nouveau post » à chaque passage.
      .where(workspaceMayUseAi('w.id', now))
      .execute(),
  );
  const due: { id: string; rank: number; since: number }[] = [];
  for (const row of rows) {
    if (row.is_running) continue;
    const last = row.last_run === null ? 0 : new Date(row.last_run as unknown as string | Date).getTime();
    if (row.generation_requested_at !== null && row.generation_requested_at.getTime() > last) {
      due.push({ id: row.id, rank: row.has_done ? 1 : 0, since: row.generation_requested_at.getTime() });
      continue;
    }
    if (row.generation_retry_at !== null) {
      if (row.generation_retry_at.getTime() <= now.getTime()) due.push({ id: row.id, rank: 2, since: row.generation_retry_at.getTime() });
      continue;
    }
    if (!row.auto_generation) continue;
    const schedule = parseCron(row.generation_cron);
    const occurrence = schedule === null ? null : lastCronOccurrence(schedule, now, row.timezone);
    if (occurrence !== null && occurrence.getTime() > last) due.push({ id: row.id, rank: 3, since: occurrence.getTime() });
  }
  return due.sort((a, b) => a.rank - b.rank || a.since - b.since).map((d) => d.id);
}

/** Travail dû : rien pendant une suspension de l'IA ; les rédactions interrompues sont reprises. */
async function nextDue(deps: GenerationDeps, now: Date): Promise<string[]> {
  if ((await activeAiHold(deps.db, now)) !== null) return [];
  await recoverInterruptedRuns(deps.db, now);
  return dueWorkspaces(deps.db, now);
}

/** Lanceur de la tâche « rédaction » : une passe courte, qui n'attend pas la fin des rédactions. */
export function generationDispatcher(deps: GenerationDeps, onError?: (workspaceId: string, error: unknown) => void): BoundedDispatcher<WeeklyOutcome> {
  return new BoundedDispatcher<WeeklyOutcome>({
    limit: deps.workspaceConcurrency ?? DEFAULT_WORKSPACE_CONCURRENCY,
    claim: async (free, running) => {
      const due = await nextDue(deps, (deps.clock ?? (() => new Date()))());
      return due
        .filter((id) => !running.has(id))
        .slice(0, free)
        .map((id) => ({ key: id, run: () => runWeeklyGeneration(deps, id) }));
    },
    ...(onError !== undefined && { onError }),
  });
}

/** Une passe complète : chaque espace dû, plusieurs à la fois, jusqu'à la fin. */
export async function runGenerationTick(deps: GenerationDeps): Promise<{ runs: WeeklyOutcome[] }> {
  const now = (deps.clock ?? (() => new Date()))();
  const due = await nextDue(deps, now);
  const runs: WeeklyOutcome[] = [];
  await pool(due, deps.workspaceConcurrency ?? DEFAULT_WORKSPACE_CONCURRENCY, async (workspaceId) => {
    runs.push(await runWeeklyGeneration(deps, workspaceId));
  });
  return { runs };
}

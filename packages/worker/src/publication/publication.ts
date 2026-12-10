/**
 * File de publication (cahier des charges, PUB-01 à PUB-05, RÈG-05, RÈG-06, RÈG-11, RÈG-22).
 *
 * Exécutée toutes les minutes (section 8.4). Chaque passage :
 * 1. reprend les envois interrompus (verrou expiré) : issue incertaine → erreur ;
 * 2. démarre les posts validés dont l'heure est atteinte, si les conditions de départ
 *    sont réunies ;
 * 3. traite les tentatives dues, une par post, sous verrou.
 *
 * Garantie d'unicité (PUB-03) : un post n'est réservé que par un processus à la fois
 * (verrou de ligne + verrou à durée limitée) ; une tentative est enregistrée AVANT l'appel
 * à LinkedIn ; une tentative à l'issue incertaine n'est jamais rejouée automatiquement.
 */
import {
  type AbandonReason,
  type Actor,
  ALWAYS_BLOCKING_ACCOUNT_STATUSES,
  API_PUBLISHABLE_ACCOUNT_STATUSES,
  LATE_GRACE_MINUTES,
  PUBLISH_RECOVERY_WINDOW_HOURS,
  type PostCommand,
  type PostStatus,
  type PublicationBlock,
  SLOT_OCCUPYING_STATUSES,
  type SendDecision,
  accountBlock,
  addMinutes,
  applyPostCommand,
  decideSend,
} from '@posts-auto/core';
import { type DB, type Database, type Tx, asSystem, calendarOf, slotRulesOf, weekStartOf } from '@posts-auto/db';
import { type Updateable, sql } from 'kysely';
import {
  type LinkedInImageMime,
  type LinkedInPublisher,
  type PublishImage,
  LinkedInError,
  FORMAT_NEEDS_API_CODE,
  MEDIA_MISSING_CODE,
  MEDIA_UNAVAILABLE_CODE,
  MEDIA_PROCESSING_CODE,
  type PublishRequest,
  type PublishPoll,
  RESHARE_NEEDS_API_CODE,
  RESHARE_PARENT_MISSING_CODE,
  afterRateLimitReset,
  describeFinalFailure,
  describeForUser,
  describeRecovery,
} from '@posts-auto/linkedin';
import { createHmac, randomUUID } from 'node:crypto';
import { type MediaStore, MediaNotFoundError } from '../media/media-store.ts';
import { enqueueTeamChat, pollOf, sendBackToValidation, sendFailedPostBackToValidation, validationStaleSql, visualNeedsReviewSql, visualRequestOpenSql, workspaceBlocks, workspaceNotBlockedByPayment, workspaceNotSuspended } from '@posts-auto/services';
import { alertRecipients, decidersOrManagers, manualPublisher, notify } from '../notifications/recipients.ts';
import { describeSlot } from '../scheduling/reschedule-job.ts';
import type { TokenCipher } from '../secrets/token-cipher.ts';

/** PUB-04 : 3 nouvelles tentatives, à 1, 5 puis 15 minutes. */
export const RETRY_DELAYS_MINUTES = [1, 5, 15] as const;
/** M4 : nouvel essai d'une vidéo en traitement chez LinkedIn, sans entamer les relances. */
export const VIDEO_PROCESSING_RETRY_MINUTES = 2;
/** Au-delà, le traitement n'est plus normal : les relances ordinaires prennent le relais. */
export const VIDEO_PROCESSING_MAX_MINUTES = 45;
/** Après ces essais, un échec certain repart seul chaque heure, pendant cette durée au plus. */
export const RECOVERY_WINDOW_HOURS = PUBLISH_RECOVERY_WINDOW_HOURS;
const RECOVERY_EVERY_MINUTES = 60;
export { LATE_GRACE_MINUTES };
/**
 * Durée du verrou d'envoi. Elle couvre le pire cas : 9 images (2 appels chacune) et la
 * création du post, à 30 s de délai maximal par appel, soit 9 min 30 s.
 */
export const DEFAULT_LEASE_MINUTES = 15;
const START_BATCH = 50;
const ATTEMPTS_PER_TICK = 20;

const SYSTEM: Actor = { kind: 'system' };

const quoted = (values: readonly string[]) => sql.join(values.map((value) => sql.lit(value)));

/**
 * RÈG-22 : seul un compte publiable entre dans la file. Le filtre est dans la requête, avant
 * sa limite : les posts d'un compte bloqué ne prennent jamais la place de ceux des autres.
 */
const accountIsPublishable = sql<boolean>`(
  (a.publish_mode = 'auto' and a.status in (${quoted(API_PUBLISHABLE_ACCOUNT_STATUSES)}))
  or (a.publish_mode <> 'auto' and a.status not in (${quoted(ALWAYS_BLOCKING_ACCOUNT_STATUSES)}))
)`;

export interface PublicationDeps {
  readonly db: Database;
  readonly linkedin: LinkedInPublisher;
  readonly media: MediaStore;
  readonly cipher: TokenCipher;
  readonly clock?: () => Date;
  readonly leaseMinutes?: number;
  /** LNK-08 : appels aux webhooks des clients (remplaçable dans les tests). */
  readonly fetch?: typeof fetch;
}

export interface PublicationReport {
  /** Posts passés en cours d'envoi. */
  readonly started: string[];
  readonly published: string[];
  /** Échec sans danger, nouvel essai programmé. */
  readonly retryScheduled: string[];
  /** Échec définitif : statut « erreur ». */
  readonly failed: string[];
  /** Issue incertaine : statut « erreur », vérification humaine. */
  readonly uncertain: string[];
  /** Repassés « à valider » (marqueur bloquant réapparu). */
  readonly withdrawn: string[];
  /** Validés trop tard : nouveau créneau (RÈG-06). */
  readonly moved: string[];
  readonly abandoned: string[];
  /** PUB-09 : envoyés par e-mail pour publication manuelle. */
  readonly manual: string[];
}

function emptyReport(): PublicationReport {
  return { started: [], published: [], retryScheduled: [], failed: [], uncertain: [], withdrawn: [], moved: [], abandoned: [], manual: [] };
}

export async function runPublicationTick(deps: PublicationDeps): Promise<PublicationReport> {
  const clock = deps.clock ?? (() => new Date());
  const report = emptyReport();
  await recoverInterruptedSends(deps, clock(), report);
  await abandonPastEvents(deps, clock(), report);
  await startDuePosts(deps, clock(), report);
  await stopRetriesAfterEvent(deps, clock(), report);
  await resumeFailedPosts(deps, clock(), report);
  for (let i = 0; i < ATTEMPTS_PER_TICK; i += 1) {
    const processed = await processNextAttempt(deps, clock, report);
    if (!processed) break;
  }
  return report;
}

// ---------------------------------------------------------------------------
// Transitions et effets communs
// ---------------------------------------------------------------------------

interface PostRef {
  readonly id: string;
  readonly workspace_id: string;
  readonly status: PostStatus;
}

/** Applique une commande du cycle de vie, met à jour le post et écrit l'historique. */
async function transition(
  trx: Tx,
  post: PostRef,
  command: PostCommand,
  at: Date,
  extra: Updateable<DB['posts']> = {},
  { hasBlockingMarkers = false, recordHistory = true }: { readonly hasBlockingMarkers?: boolean; readonly recordHistory?: boolean } = {},
): Promise<void> {
  const result = applyPostCommand({ status: post.status, hasBlockingMarkers }, command, SYSTEM, at);
  if (!result.ok) throw new Error(`Transition refusée (${command.type} depuis ${post.status}) : ${result.error}`);
  const updated = await trx
    .updateTable('posts')
    .set({ ...extra, status: result.status })
    .where('id', '=', post.id)
    .where('status', '=', post.status)
    .executeTakeFirst();
  if (updated.numUpdatedRows !== 1n) throw new Error(`Le post ${post.id} a changé de statut pendant la transition`);
  if (!recordHistory) return;
  await trx
    .insertInto('post_status_history')
    .values({
      workspace_id: post.workspace_id,
      post_id: post.id,
      from_status: result.change.from,
      to_status: result.change.to,
      actor_kind: 'system',
      reason: result.change.reason,
      at,
    })
    .execute();
}

/** Ce que la règle unique de départ doit savoir d'un post lu par la file. */
interface DepartureFacts {
  readonly id: string;
  readonly workspace_id: string;
  readonly account_id: string;
  readonly scheduled_at: Date;
  readonly must_publish_by: Date | null;
  readonly has_blocking_markers: boolean | null;
  readonly first_comment_has_markers: boolean;
  readonly validation_stale: boolean;
  readonly visual_needs_review: boolean;
  readonly visual_request_open: boolean;
  readonly timezone: string;
  readonly allowed_hours: unknown;
  readonly holidays_calendar: string;
  readonly slot_step_minutes: number;
  readonly max_posts_per_account_per_day: number;
  readonly min_gap_minutes: number;
  readonly max_posts_per_slot: number;
}

/**
 * Applique `decideSend` à un post de la file. Les comptes, espaces et abonnements bloqués sont
 * déjà écartés par les requêtes, sauf pour l'e-mail de publication, qui donne son `block`.
 * `withSlots: false` : post à l'heure, l'occupation est inutile.
 */
async function departureOf(
  trx: Tx,
  post: DepartureFacts,
  now: Date,
  { holdsSlot, isRetry, withSlots = true, block = null }: { readonly holdsSlot: boolean; readonly isRetry: boolean; readonly withSlots?: boolean; readonly block?: PublicationBlock | null },
): Promise<{ readonly decision: SendDecision; readonly calendar: ReturnType<typeof calendarOf> }> {
  const calendar = calendarOf(post as Parameters<typeof calendarOf>[0]);
  const occupied = withSlots
    ? await trx
        .selectFrom('posts')
        .select(['id as postId', 'account_id as accountId', 'scheduled_at as at'])
        .where('workspace_id', '=', post.workspace_id)
        .where('status', 'in', [...SLOT_OCCUPYING_STATUSES])
        .where('scheduled_at', '>=', addMinutes(now, -24 * 60))
        .where('scheduled_at', '<=', addMinutes(now, 35 * 24 * 60))
        .execute()
    : [];
  const decision = decideSend(
    {
      postId: post.id,
      accountId: post.account_id,
      scheduledAt: post.scheduled_at,
      mustPublishBy: post.must_publish_by,
      hasBlockingMarkers: post.has_blocking_markers !== false || post.first_comment_has_markers,
      validationStale: post.validation_stale,
      visualNeedsReview: post.visual_needs_review,
      visualRequestOpen: post.visual_request_open,
      block,
      holdsSlot,
      isRetry,
    },
    now,
    { calendar, rules: slotRulesOf(post as Parameters<typeof slotRulesOf>[0]), occupied },
  );
  return { decision, calendar };
}

async function audit(trx: Tx, workspaceId: string, action: string, postId: string, details: Record<string, unknown>, at: Date) {
  const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow();
  await trx
    .insertInto('audit_log')
    .values({ org_id: ws.org_id, workspace_id: workspaceId, actor_kind: 'system', action, entity: 'post', entity_id: postId, details: JSON.stringify(details), at })
    .execute();
}

// ---------------------------------------------------------------------------
// 1. Envois interrompus
// ---------------------------------------------------------------------------

const INTERRUPTED_MESSAGE =
  'Publication incertaine : l’envoi a été interrompu avant la réponse de LinkedIn. Vérifiez sur LinkedIn avant de réessayer, pour éviter un doublon.';

async function recoverInterruptedSends(deps: PublicationDeps, now: Date, report: PublicationReport) {
  await asSystem(deps.db, async (trx) => {
    const stale = await trx
      .selectFrom('posts')
      .select(['id', 'workspace_id', 'account_id', 'status', 'published_manually'])
      .where('status', '=', 'en_publication')
      .where('publish_lease_until', '<', now)
      .forUpdate()
      .skipLocked()
      .execute();
    for (const post of stale) {
      const running = await trx
        .updateTable('publish_attempts')
        .set({ finished_at: now, outcome: 'unknown', error_message: 'Interruption pendant l’envoi' })
        .where('post_id', '=', post.id)
        .where('finished_at', 'is', null)
        .executeTakeFirst();
      if (running.numUpdatedRows === 0n) {
        // Verrou expiré sans tentative en cours : rien n'est parti, on remet le post en file.
        await trx.updateTable('posts').set({ publish_lease_until: null, next_publish_attempt_at: now }).where('id', '=', post.id).execute();
        continue;
      }
      // PUB-09 : le processus s'est arrêté pendant l'envoi de l'ordre : il est peut-être parti.
      if (post.published_manually) {
        await markManualOrderUncertain(trx, post, now);
        report.uncertain.push(post.id);
        continue;
      }
      await transition(trx, post, { type: 'markFailed', message: INTERRUPTED_MESSAGE }, now, {
        publish_lease_until: null,
        next_publish_attempt_at: null,
        last_error: INTERRUPTED_MESSAGE,
      });
      const recipients = await alertRecipients(trx, post.workspace_id, post.account_id);
      await notify(trx, recipients, post.workspace_id, 'publication_erreur', { postId: post.id, message: INTERRUPTED_MESSAGE, uncertain: true }, ['email', 'in_app']);
      await audit(trx, post.workspace_id, 'post.publication_incertaine', post.id, { cause: 'interruption' }, now);
      report.uncertain.push(post.id);
    }
  });
}

// ---------------------------------------------------------------------------
// 2. Démarrage des posts dus
// ---------------------------------------------------------------------------

const BLOCKING_MARKER_REASON = 'Marqueur [À COMPLÉTER] ou [À VÉRIFIER] présent : nouvelle validation nécessaire';
const VALIDATION_BEFORE_DISCONNECTION = 'Compte LinkedIn déconnecté depuis la validation : nouvelle validation nécessaire';
const OUTDATED_VISUAL = 'L’image reprend un ancien texte ou porte un défaut : nouvelle validation nécessaire';
const DISCARDED_VISUAL = 'Un nouveau visuel a été demandé : l’image actuelle ne part pas, nouvelle validation nécessaire';

/** Sortie du circuit décidée par la file : le titulaire et les administrateurs savent pourquoi. */
async function abandonWithAlert(
  trx: Tx,
  post: PostRef & { readonly account_id: string; readonly display_name: string | null },
  reason: AbandonReason,
  now: Date,
  report: PublicationReport,
) {
  await transition(trx, post, { type: 'abandon', reason }, now);
  const recipients = await alertRecipients(trx, post.workspace_id, post.account_id);
  await notify(trx, recipients, post.workspace_id, 'post_abandonne', { postId: post.id, reason, accountName: post.display_name, validated: true }, ['email', 'in_app']);
  await audit(trx, post.workspace_id, 'post.abandonne', post.id, { reason }, now);
  report.abandoned.push(post.id);
}

/**
 * RÈG-11 : l'événement est passé, le post validé ne partira plus. L'alerte part tout de suite,
 * même si le compte est encore à reconnecter : personne ne doit le croire parti.
 */
async function abandonPastEvents(deps: PublicationDeps, now: Date, report: PublicationReport) {
  await asSystem(deps.db, async (trx) => {
    const posts = await trx
      .selectFrom('posts as p')
      .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
      .select(['p.id', 'p.workspace_id', 'p.account_id', 'p.status', 'a.display_name'])
      .where('p.status', '=', 'valide')
      .where('p.must_publish_by', '<', now)
      .where(workspaceNotSuspended('p.workspace_id'))
      .where(workspaceNotBlockedByPayment('p.workspace_id', now))
      .orderBy('p.must_publish_by')
      .limit(START_BATCH)
      .forUpdate('p')
      .skipLocked()
      .execute();
    for (const post of posts) await abandonWithAlert(trx, post, 'evenement_passe', now, report);
  });
}

async function startDuePosts(deps: PublicationDeps, now: Date, report: PublicationReport) {
  await asSystem(deps.db, async (trx) => {
    const due = await trx
      .selectFrom('posts as p')
      .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
      .innerJoin('workspaces as w', 'w.id', 'p.workspace_id')
      .innerJoin('organizations as o', 'o.id', 'w.org_id')
      .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
      .select([
        'p.id',
        'p.workspace_id',
        'p.account_id',
        'p.status',
        'p.scheduled_at',
        'p.must_publish_by',
        'p.week_start',
        'p.first_comment',
        'p.first_comment_has_markers',
        validationStaleSql.as('validation_stale'),
        visualNeedsReviewSql.as('visual_needs_review'),
        visualRequestOpenSql.as('visual_request_open'),
        'v.has_blocking_markers',
        'a.publish_mode',
        'a.display_name',
        'a.holder_user_id',
        'v.body',
        'w.timezone',
        'w.allowed_hours',
        'w.holidays_calendar',
        'w.slot_step_minutes',
        'w.max_posts_per_account_per_day',
        'w.min_gap_minutes',
        'w.max_posts_per_slot',
      ])
      .where('p.status', '=', 'valide')
      .where('p.scheduled_at', '<=', now)
      // Abonnement suspendu (FAC-06), espace en pause, compte non connecté (RÈG-22) : le post
      // reste validé, hors de la file, et partira quand la situation sera rétablie.
      .where('w.status', '=', 'active')
      .where('o.status', 'in', ['active', 'past_due'])
      .where(accountIsPublishable)
      .where(workspaceNotSuspended('p.workspace_id'))
      .where(workspaceNotBlockedByPayment('p.workspace_id', now))
      .orderBy('p.scheduled_at')
      .limit(START_BATCH)
      .forUpdate('p')
      .skipLocked()
      .execute();

    for (const post of due) {
      // PUB-09 : publication manuelle : le post part par e-mail au titulaire.
      const manual = post.publish_mode === 'manual';
      const late = now.getTime() - post.scheduled_at.getTime() > LATE_GRACE_MINUTES * 60_000;
      const { decision, calendar } = await departureOf(trx, post, now, { holdsSlot: true, isRetry: false, withSlots: late });

      // RÈG-11 ou RÈG-06 : il ne peut plus partir.
      if (decision.kind === 'stop') {
        await abandonWithAlert(trx, post, decision.reason, now, report);
        continue;
      }

      if (decision.kind === 'revalidate') {
        // RÈG-05 : un marqueur (réapparu après une correction) renvoie en validation, comme une
        // déconnexion depuis la validation ou une image restée sur un ancien texte.
        await sendBackForCause(trx, post, decision.cause, now);
        report.withdrawn.push(post.id);
        continue;
      }
      if (decision.kind === 'blocked') continue;

      // RÈG-06 / RÈG-22 : très en retard (compte reconnecté, validation tardive, panne).
      if (decision.kind === 'wait') {
        const weekStart = weekStartOf(decision.at, calendar);
        await trx.updateTable('posts').set({ scheduled_at: decision.at, week_start: weekStart }).where('id', '=', post.id).execute();
        // VAL-09, RÈG-22 : le déplacement est tracé et annoncé (statut inchangé).
        await trx
          .insertInto('post_status_history')
          .values({
            workspace_id: post.workspace_id,
            post_id: post.id,
            from_status: 'valide',
            to_status: 'valide',
            actor_kind: 'system',
            reason: `Départ manqué : ${describeSlot(post.scheduled_at, post.timezone)} → ${describeSlot(decision.at, post.timezone)}`,
            at: now,
          })
          .execute();
        const moved = await decidersOrManagers(trx, post.workspace_id, post.account_id);
        await notify(
          trx,
          moved.userIds,
          post.workspace_id,
          'post_replanifie',
          { postId: post.id, accountName: post.display_name, from: post.scheduled_at.toISOString(), to: decision.at.toISOString(), movedToAnotherWeek: weekStart !== post.week_start, late: true, ...moved.extra },
          ['email', 'in_app'],
        );
        report.moved.push(post.id);
        continue;
      }

      if (manual) {
        await sendForManualPublication(trx, post, now);
        report.manual.push(post.id);
        continue;
      }

      await transition(trx, post, { type: 'startPublishing' }, now, {
        publish_retries_left: RETRY_DELAYS_MINUTES.length,
        next_publish_attempt_at: now,
        publish_lease_until: null,
        last_error: null,
      });
      report.started.push(post.id);
    }
  });
}

/** Retour en validation décidé par la règle de départ. */
async function sendBackForCause(trx: Tx, post: PostRef & { readonly account_id: string }, cause: 'marqueur' | 'deconnexion' | 'visuel_demande' | 'visuel', now: Date): Promise<void> {
  if (cause === 'marqueur') await sendBackToValidation(trx, post, BLOCKING_MARKER_REASON, 'marqueur', now);
  else if (cause === 'visuel_demande') await sendBackToValidation(trx, post, DISCARDED_VISUAL, 'visuel_demande', now);
  else if (cause === 'visuel') await sendBackToValidation(trx, post, OUTDATED_VISUAL, 'visuel_ancien', now);
  else await sendBackToValidation(trx, post, VALIDATION_BEFORE_DISCONNECTION, 'deconnexion', now);
}

interface ManualPost extends PostRef {
  readonly account_id: string;
  readonly scheduled_at: Date;
  readonly body: string | null;
  readonly first_comment: string | null;
  readonly display_name: string | null;
  readonly holder_user_id: string | null;
}

/**
 * PUB-09 : au créneau, le post validé part par e-mail à une seule personne (titulaire, sinon
 * délégué, sinon administrateur désigné), avec le texte et les images, au lieu de l'API. Il reste
 * « en cours d'envoi » jusqu'à la confirmation de l'e-mail, et tant que l'e-mail n'est pas parti,
 * tout peut encore l'arrêter (`holdManualEmail`).
 */
async function sendForManualPublication(trx: Tx, post: ManualPost, now: Date) {
  await transition(trx, post, { type: 'startPublishing' }, now, { publish_lease_until: null, next_publish_attempt_at: null, last_error: null, published_manually: true });
  await queueManualEmail(trx, post, now);
}

async function queueManualEmail(trx: Tx, post: ManualPost, now: Date) {
  // Chaque départ a son identifiant : l'e-mail d'un départ annulé ne servira jamais au suivant.
  const sendId = randomUUID();
  await trx.updateTable('posts').set({ manual_send_id: sendId }).where('id', '=', post.id).execute();
  const media = await trx
    .selectFrom('post_media as pm')
    .innerJoin('media_assets as m', 'm.id', 'pm.asset_id')
    .select(['pm.asset_id', 'm.mime'])
    .where('pm.post_id', '=', post.id)
    .execute();
  const images = media.filter((item) => item.mime !== 'video/mp4');
  const { poll, reshare_of_post_id: reshareOf } = await trx.selectFrom('posts').select(['poll', 'reshare_of_post_id']).where('id', '=', post.id).executeTakeFirstOrThrow();
  // M10 : un relais se publie en repartageant le post de la page, pas comme un post à part.
  const parent = reshareOf === null ? undefined : await trx.selectFrom('posts').select('external_post_url').where('id', '=', reshareOf).executeTakeFirst();
  const { publisherId, publisherName, informed } = await manualPublisher(trx, post.workspace_id, post.account_id);
  const accountName = post.display_name ?? 'votre compte LinkedIn';
  // Q1-02 : un ordre précédent est peut-être arrivé : celui-ci le dit, pour une seule publication.
  const earlier = await trx.selectFrom('publish_attempts').select('id').where('post_id', '=', post.id).where('outcome', '=', 'unknown').where('idempotency_key', 'like', 'manuel:%').executeTakeFirst();
  if (publisherId !== null) {
    await notify(
      trx,
      [publisherId],
      post.workspace_id,
      'publication_manuelle',
      {
        postId: post.id,
        sendId,
        publisherId,
        accountName,
        scheduledAt: post.scheduled_at.toISOString(),
        body: post.body ?? '',
        firstComment: post.first_comment,
        images: images.length,
        // M4 : la vidéo est trop lourde pour un e-mail ; le sondage se recrée sur LinkedIn.
        ...(images.length < media.length && { video: true }),
        ...(pollOf(poll) !== null && { poll: pollOf(poll) }),
        ...(parent !== undefined && { reshare: true, reshareUrl: parent.external_post_url }),
        soleRecipient: informed.length > 0,
        ...(earlier !== undefined && { resend: true }),
      },
      ['email', 'in_app'],
    );
    // Les autres savent qui s'en charge : rien à publier de leur côté.
    await notify(trx, informed, post.workspace_id, 'publication_manuelle_info', { postId: post.id, sendId, accountName, publisherName }, ['in_app']);
  }
  await audit(trx, post.workspace_id, 'post.envoye_publication_manuelle', post.id, { recipients: publisherId === null ? 0 : 1, informed: informed.length }, now);
  // Personne à prévenir : le post ne reste pas « en cours d'envoi » pour toujours.
  if (publisherId === null) await settleManualPublication(trx, post.id, now);
}

const MANUAL_EMAIL_FAILED = 'L’e-mail de publication n’a pas pu être envoyé : le post n’est pas parti. Utilisez « Réessayer la publication ».';
export const MANUAL_ORDER_UNCERTAIN =
  'L’e-mail « À publier maintenant » est peut-être parti, sans confirmation. S’il est dans votre messagerie, publiez le post depuis cet e-mail. Vérifiez LinkedIn, puis indiquez ici s’il est en ligne : rien ne sera renvoyé sans votre accord.';
/** Q1-02 : ce que voit toute l'équipe sur le post ; la page dit ensuite qui décide d'un renvoi. */
export const MANUAL_ORDER_UNCERTAIN_STATUS = 'L’e-mail « À publier maintenant » est peut-être parti, sans confirmation : il n’a pas été renvoyé.';
/** Couvre le délai maximal d'un appel au fournisseur d'e-mails (15 s), avec une large marge. */
export const MANUAL_SEND_LEASE_MINUTES = 5;

/**
 * Z1-04 : l'intention d'envoyer l'ordre, inscrite et validée AVANT l'appel au fournisseur, comme
 * une tentative vers LinkedIn (PUB-03). Si l'issue se perd, elle reste inscrite : l'ordre n'est
 * pas renvoyé. Renvoie null si un envoi est déjà en cours pour ce post. Sous le verrou du post.
 */
export async function beginManualSend(trx: Tx, postId: string, workspaceId: string, sendId: string | null, recipientUserId: string, now: Date): Promise<string | null> {
  const running = await trx.selectFrom('publish_attempts').select('id').where('post_id', '=', postId).where('finished_at', 'is', null).executeTakeFirst();
  if (running !== undefined) return null;
  const last = await trx.selectFrom('publish_attempts').select((eb) => eb.fn.max('attempt').as('attempt')).where('post_id', '=', postId).executeTakeFirst();
  const attempt = (last?.attempt ?? 0) + 1;
  const row = await trx
    .insertInto('publish_attempts')
    // Q1-02 : le destinataire est inscrit avec l'envoi : si l'issue se perd, c'est lui qui décide d'un renvoi.
    .values({ workspace_id: workspaceId, post_id: postId, attempt, idempotency_key: `manuel:${sendId ?? postId}:${attempt}`, started_at: now, recipient_user_id: recipientUserId })
    .returning('id')
    .executeTakeFirstOrThrow();
  await trx.updateTable('posts').set({ publish_lease_until: addMinutes(now, MANUAL_SEND_LEASE_MINUTES), next_publish_attempt_at: null }).where('id', '=', postId).execute();
  return row.id;
}

export type ManualSendOutcome =
  | { readonly kind: 'sent' }
  /** Le fournisseur a refusé le message : rien n'est parti, un nouvel essai est possible. */
  | { readonly kind: 'not_sent'; readonly retry: boolean; readonly error: string }
  /** Réponse perdue, panne : le message est peut-être parti. */
  | { readonly kind: 'unknown'; readonly error: string };

/** Enregistre l'issue de l'envoi de l'ordre et en tire le sort du post. */
export async function finishManualSend(trx: Tx, order: { readonly notificationId: string; readonly postId: string; readonly attemptId: string }, outcome: ManualSendOutcome, now: Date): Promise<void> {
  const post = await trx.selectFrom('posts').select(['id', 'workspace_id', 'account_id', 'status']).where('id', '=', order.postId).forUpdate().executeTakeFirst();
  const closed = await trx
    .updateTable('publish_attempts')
    .set({
      finished_at: now,
      outcome: outcome.kind === 'sent' ? 'published' : outcome.kind === 'unknown' ? 'unknown' : 'not_created',
      ...(outcome.kind !== 'sent' && { error_code: 'email_manuel', error_message: outcome.error }),
    })
    .where('id', '=', order.attemptId)
    .where('finished_at', 'is', null)
    .executeTakeFirst();
  // La reprise a déjà classé cet envoi comme incertain : une personne vérifie, le post n'est pas touché.
  if (closed.numUpdatedRows === 0n || post === undefined) {
    if (outcome.kind === 'sent') await trx.updateTable('notifications').set({ delivery_status: 'sent', sent_at: now, last_error: null }).where('id', '=', order.notificationId).execute();
    return;
  }
  if (outcome.kind === 'sent') {
    await trx.updateTable('notifications').set({ delivery_status: 'sent', sent_at: now }).where('id', '=', order.notificationId).execute();
    await trx.updateTable('posts').set({ publish_lease_until: null }).where('id', '=', post.id).execute();
    await settleManualPublication(trx, post.id, now);
    return;
  }
  if (outcome.kind === 'unknown') {
    if (post.status === 'en_publication') await markManualOrderUncertain(trx, post, now);
    else await trx.updateTable('notifications').set({ delivery_status: 'unknown', last_error: outcome.error }).where('id', '=', order.notificationId).execute();
    return;
  }
  await trx.updateTable('notifications').set({ delivery_status: outcome.retry ? null : 'failed', last_error: outcome.error }).where('id', '=', order.notificationId).execute();
  await trx.updateTable('posts').set({ publish_lease_until: null }).where('id', '=', post.id).execute();
  await settleManualPublication(trx, post.id, now);
}

/**
 * Z1-04 : l'ordre est peut-être parti. Il n'est pas renvoyé : le post passe en issue incertaine
 * (« Il est bien en ligne » ou republier en connaissance de cause). La personne désignée reçoit
 * l'alerte par e-mail ; les autres la voient dans l'application.
 */
async function markManualOrderUncertain(trx: Tx, post: PostRef & { readonly account_id: string }, now: Date): Promise<void> {
  const orders = await trx
    .updateTable('notifications')
    .set({ delivery_status: 'unknown', last_error: 'Issue de l’envoi inconnue : non renvoyé' })
    .where('kind', '=', 'publication_manuelle')
    .where('channel', '=', 'email')
    .where('delivery_status', '=', 'sending')
    .where(sql<string>`payload ->> 'postId'`, '=', post.id)
    .returning('user_id')
    .execute();
  await transition(trx, post, { type: 'markFailed', message: MANUAL_ORDER_UNCERTAIN_STATUS }, now, {
    publish_lease_until: null,
    next_publish_attempt_at: null,
    publish_resume_until: null,
    last_error: MANUAL_ORDER_UNCERTAIN_STATUS,
  });
  const everyone = await alertRecipients(trx, post.workspace_id, post.account_id);
  const attempt = await trx.selectFrom('publish_attempts').select('recipient_user_id').where('post_id', '=', post.id).orderBy('attempt', 'desc').limit(1).executeTakeFirst();
  const designated = attempt?.recipient_user_id ?? orders[0]?.user_id ?? (await manualPublisher(trx, post.workspace_id, post.account_id)).publisherId;
  await notify(trx, designated === null ? everyone : [designated], post.workspace_id, 'publication_erreur', { postId: post.id, message: designated === null ? MANUAL_ORDER_UNCERTAIN_STATUS : MANUAL_ORDER_UNCERTAIN, uncertain: true }, ['email', 'in_app']);
  const others = designated === null ? [] : everyone.filter((id) => id !== designated);
  if (others.length > 0) {
    const payload = { postId: post.id, message: MANUAL_ORDER_UNCERTAIN_STATUS, uncertain: true };
    await trx
      .insertInto('notifications')
      .values(others.map((userId) => ({ user_id: userId, workspace_id: post.workspace_id, kind: 'publication_erreur', channel: 'in_app', payload: JSON.stringify(payload) })))
      .execute();
  }
  await audit(trx, post.workspace_id, 'post.publication_incertaine', post.id, { cause: 'email_manuel' }, now);
}

/**
 * PUB-09 : le sort de l'e-mail décide du sort du post. Un seul e-mail reçu suffit ; tant qu'un
 * envoi reste possible, le post attend ; sinon il passe en erreur et l'équipe est alertée.
 */
export async function settleManualPublication(trx: Tx, postId: string, now: Date): Promise<void> {
  const post = await trx
    .selectFrom('posts')
    .select(['id', 'workspace_id', 'account_id', 'status', 'published_manually', 'manual_send_id'])
    .where('id', '=', postId)
    .forUpdate()
    .executeTakeFirst();
  if (post === undefined || post.status !== 'en_publication' || !post.published_manually) return;
  // Seuls les e-mails du départ en cours comptent : un e-mail d'un départ annulé ne publie rien.
  const mails = await trx
    .selectFrom('notifications')
    .select('delivery_status')
    .where('kind', '=', 'publication_manuelle')
    .where('channel', '=', 'email')
    .where(sql<string>`payload ->> 'postId'`, '=', postId)
    .$if(post.manual_send_id !== null, (query) => query.where(sql<string>`payload ->> 'sendId'`, '=', post.manual_send_id as string))
    .execute();
  if (mails.some((mail) => mail.delivery_status === 'sent')) {
    await transition(trx, post, { type: 'markPublished' }, now, { published_at: now, last_error: null });
    return;
  }
  if (mails.some((mail) => mail.delivery_status === null || mail.delivery_status === 'sending')) return;
  await transition(trx, post, { type: 'markFailed', message: MANUAL_EMAIL_FAILED }, now, { last_error: MANUAL_EMAIL_FAILED });
  const recipients = await alertRecipients(trx, post.workspace_id, post.account_id);
  await notify(trx, recipients, post.workspace_id, 'publication_erreur', { postId: post.id, message: MANUAL_EMAIL_FAILED, uncertain: false }, ['email', 'in_app']);
  await audit(trx, post.workspace_id, 'post.publication_echec', post.id, { cause: 'email_manuel' }, now);
}

export type ManualEmailGate =
  | { readonly kind: 'send'; readonly body: string; readonly firstComment: string | null; readonly images: number }
  /** `keepNotice` : l'ordre a déjà été donné pour ce départ, sa notification reste valable. */
  | { readonly kind: 'cancelled'; readonly reason: string; readonly keepNotice?: true };

/**
 * PUB-09 : juste avant l'envoi de l'e-mail, sous le verrou du post, la règle unique de départ
 * s'applique comme juste avant un appel à LinkedIn. Après une déconnexion, une pause, un refus ou
 * la fin de l'événement, rien ne part et le post ne devient pas « publié ». L'appelant inscrit
 * l'intention d'envoi dans cette même transaction (`beginManualSend`) : une fois validée, un refus
 * trouve un envoi en cours.
 */
export async function holdManualEmail(trx: Tx, postId: string, sendId: string | null, isRetry: boolean, now: Date): Promise<ManualEmailGate> {
  const post = await trx
    .selectFrom('posts as p')
    .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
    .innerJoin('workspaces as w', 'w.id', 'p.workspace_id')
    .innerJoin('organizations as o', 'o.id', 'w.org_id')
    .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
    .select([
      'p.id',
      'p.workspace_id',
      'p.account_id',
      'p.status',
      'p.scheduled_at',
      'p.must_publish_by',
      'p.week_start',
      'p.first_comment',
      'p.first_comment_has_markers',
      'p.published_manually',
      'p.manual_send_id',
      validationStaleSql.as('validation_stale'),
      visualNeedsReviewSql.as('visual_needs_review'),
      visualRequestOpenSql.as('visual_request_open'),
      'v.has_blocking_markers',
      'v.body',
      'a.status as account_status',
      'a.publish_mode',
      'a.display_name as account_display_name',
      'o.status as org_status',
      'w.timezone',
      'w.allowed_hours',
      'w.holidays_calendar',
      'w.slot_step_minutes',
      'w.max_posts_per_account_per_day',
      'w.min_gap_minutes',
      'w.max_posts_per_slot',
    ])
    .where('p.id', '=', postId)
    .forUpdate('p')
    .executeTakeFirst();
  if (post === undefined) return { kind: 'cancelled', reason: 'Post supprimé : e-mail non envoyé' };
  if (post.manual_send_id !== sendId) return { kind: 'cancelled', reason: 'Départ annulé depuis : e-mail non envoyé' };

  const images = await trx.selectFrom('post_media').select('asset_id').where('post_id', '=', post.id).execute();
  const content = { kind: 'send', body: post.body ?? '', firstComment: post.first_comment, images: images.length } as const;
  // Un même départ ne donne qu'un ordre : le premier e-mail parti a publié le post.
  if (post.status === 'publie' && post.published_manually) return { kind: 'cancelled', reason: 'Ordre de publication déjà envoyé pour ce départ', keepNotice: true };
  if (post.status !== 'en_publication' || !post.published_manually) return { kind: 'cancelled', reason: 'Post retiré ou refusé depuis : e-mail non envoyé' };

  // Revenu en publication automatique : il repart à son créneau par l'API, pas par e-mail.
  if (post.publish_mode !== 'manual') {
    await requeueManual(trx, post, 'Publication automatique rétablie : le post reprend sa place dans la file', now);
    return { kind: 'cancelled', reason: 'Compte revenu en publication automatique : e-mail non envoyé' };
  }
  const workspaceBlock = (await workspaceBlocks(trx, [post.workspace_id], now)).get(post.workspace_id) ?? null;
  const orgBlock: PublicationBlock | null = post.org_status === 'active' || post.org_status === 'past_due' ? null : 'paiement';
  const block = workspaceBlock ?? orgBlock ?? accountBlock(post.account_status, post.publish_mode);
  if (await holdAttempt(trx, post, now, emptyReport(), { block, isRetry, requeueWhenBlocked: true })) {
    return { kind: 'cancelled', reason: 'Le post ne peut plus partir maintenant : e-mail non envoyé' };
  }
  return content;
}

/** Le post attend de nouveau son départ : validé, hors de l'envoi par e-mail. */
async function requeueManual(trx: Tx, post: PostRef, reason: string, now: Date): Promise<void> {
  await transition(trx, post, { type: 'requeue', reason }, now, { next_publish_attempt_at: null, publish_lease_until: null, publish_resume_until: null, last_error: null, published_manually: false, manual_send_id: null });
}

/** L'e-mail n'est pas parti : sa notification « à publier maintenant » n'a plus d'objet. */
export async function withdrawManualNotice(trx: Tx, postId: string, sendId: string | null): Promise<void> {
  if (sendId === null) return;
  await trx
    .deleteFrom('notifications')
    .where('kind', 'in', ['publication_manuelle', 'publication_manuelle_info'])
    .where('channel', '=', 'in_app')
    .where(sql<string>`payload ->> 'postId'`, '=', postId)
    .where(sql<string>`payload ->> 'sendId'`, '=', sendId)
    .execute();
}

// ---------------------------------------------------------------------------
// 3. Tentatives
// ---------------------------------------------------------------------------

const EVENT_PASSED_MESSAGE = 'L’événement annoncé par ce post est passé : la publication est arrêtée.';

/**
 * RÈG-11 : une nouvelle tentative ne part jamais après l'événement, y compris quand elle a
 * attendu la fin d'une suspension. Elle est programmée, donc aucun envoi n'est en cours.
 */
async function stopRetriesAfterEvent(deps: PublicationDeps, now: Date, report: PublicationReport) {
  await asSystem(deps.db, async (trx) => {
    const expired = await trx
      .selectFrom('posts')
      .select(['id', 'workspace_id', 'account_id', 'status'])
      .where('status', '=', 'en_publication')
      .where('next_publish_attempt_at', '<=', now)
      .where('must_publish_by', '<', now)
      .where((eb) => eb.or([eb('publish_lease_until', 'is', null), eb('publish_lease_until', '<', now)]))
      .where(workspaceNotSuspended('posts.workspace_id'))
      .where(workspaceNotBlockedByPayment('posts.workspace_id', now))
      .forUpdate()
      .skipLocked()
      .execute();
    for (const post of expired) {
      await transition(trx, post, { type: 'markFailed', message: EVENT_PASSED_MESSAGE }, now, {
        publish_lease_until: null,
        next_publish_attempt_at: null,
        last_error: EVENT_PASSED_MESSAGE,
      });
      const recipients = await alertRecipients(trx, post.workspace_id, post.account_id);
      await notify(trx, recipients, post.workspace_id, 'publication_erreur', { postId: post.id, message: EVENT_PASSED_MESSAGE, uncertain: false }, ['email', 'in_app']);
      await audit(trx, post.workspace_id, 'post.publication_echec', post.id, { cause: 'evenement_passe' }, now);
      report.failed.push(post.id);
    }
  });
}

/**
 * PUB-04 : un échec certain, après les essais rapprochés, repart seul à l'heure prévue. Au
 * moment de repartir, RÈG-06 s'applique comme à tout post en retard : jamais hors des plages
 * autorisées, jamais sur le créneau d'un autre post, jamais après l'événement.
 */
async function resumeFailedPosts(deps: PublicationDeps, now: Date, report: PublicationReport) {
  await asSystem(deps.db, async (trx) => {
    const due = await trx
      .selectFrom('posts as p')
      .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
      .innerJoin('workspaces as w', 'w.id', 'p.workspace_id')
      .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
      .select([
        'p.id',
        'p.workspace_id',
        'p.account_id',
        'p.status',
        'p.scheduled_at',
        'p.must_publish_by',
        'p.publish_resume_until',
        'p.first_comment_has_markers',
        validationStaleSql.as('validation_stale'),
        visualNeedsReviewSql.as('visual_needs_review'),
        visualRequestOpenSql.as('visual_request_open'),
        'v.has_blocking_markers',
        'w.timezone',
        'w.allowed_hours',
        'w.holidays_calendar',
        'w.slot_step_minutes',
        'w.max_posts_per_account_per_day',
        'w.min_gap_minutes',
        'w.max_posts_per_slot',
      ])
      .where('p.status', '=', 'erreur')
      .where('p.publish_resume_until', 'is not', null)
      .where('p.next_publish_attempt_at', '<=', now)
      .where('w.status', '=', 'active')
      .where(accountIsPublishable)
      .where(workspaceNotSuspended('p.workspace_id'))
      .where(workspaceNotBlockedByPayment('p.workspace_id', now))
      .orderBy('p.next_publish_attempt_at')
      .limit(ATTEMPTS_PER_TICK)
      .forUpdate('p')
      .skipLocked()
      .execute();

    for (const post of due) {
      const deadline = post.publish_resume_until as Date;
      if (post.has_blocking_markers !== false || post.first_comment_has_markers) {
        await stopRecovery(trx, post, 'Le texte contient un passage à compléter : complétez-le, puis réessayez la publication.', now, report);
        continue;
      }
      if (now.getTime() > deadline.getTime()) {
        await stopRecovery(trx, post, 'LinkedIn est resté indisponible : le post n’est pas parti. Utilisez « Réessayer la publication ».', now, report);
        continue;
      }
      const { decision, calendar } = await departureOf(trx, post, now, { holdsSlot: false, isRetry: true });
      if (decision.kind === 'blocked') continue;
      if (decision.kind === 'revalidate') {
        if (decision.cause === 'visuel_demande') await sendFailedPostBackToValidation(trx, post, DISCARDED_VISUAL, 'visuel_demande', now);
        else if (decision.cause === 'visuel') await sendFailedPostBackToValidation(trx, post, OUTDATED_VISUAL, 'visuel_ancien', now);
        else await sendFailedPostBackToValidation(trx, post, VALIDATION_BEFORE_DISCONNECTION, 'deconnexion', now, { stopReason: 'compte_deconnecte' });
        report.withdrawn.push(post.id);
        continue;
      }
      if (decision.kind === 'stop') {
        await stopRecovery(trx, post, decision.reason === 'evenement_passe' ? EVENT_PASSED_MESSAGE : 'Aucun créneau libre n’a été trouvé pour ce post : choisissez-en un, puis réessayez la publication.', now, report);
        continue;
      }
      if (decision.kind === 'wait') {
        // Nuit ou week-end : le premier créneau permis garde son essai, sans rallonger la reprise au-delà.
        const until = new Date(Math.max(deadline.getTime(), decision.at.getTime()));
        await trx
          .updateTable('posts')
          .set({ scheduled_at: decision.at, week_start: weekStartOf(decision.at, calendar), next_publish_attempt_at: decision.at, publish_resume_until: until })
          .where('id', '=', post.id)
          .execute();
        report.moved.push(post.id);
        continue;
      }
      await transition(
        trx,
        post,
        { type: 'autoRetry' },
        now,
        { scheduled_at: decision.at, week_start: weekStartOf(decision.at, calendar), publish_retries_left: 0, next_publish_attempt_at: now, publish_lease_until: null },
        { recordHistory: false },
      );
    }
  });
}

/** Fin de la reprise automatique : le message dit quoi faire et l'équipe est alertée. */
async function stopRecovery(trx: Tx, post: PostRef & { readonly account_id: string }, message: string, now: Date, report: PublicationReport) {
  await trx.updateTable('posts').set({ next_publish_attempt_at: null, publish_resume_until: null, last_error: message }).where('id', '=', post.id).execute();
  await trx
    .insertInto('post_status_history')
    .values({ workspace_id: post.workspace_id, post_id: post.id, from_status: 'erreur', to_status: 'erreur', actor_kind: 'system', reason: message, at: now })
    .execute();
  const recipients = await alertRecipients(trx, post.workspace_id, post.account_id);
  await notify(trx, recipients, post.workspace_id, 'publication_erreur', { postId: post.id, message, uncertain: false }, ['email', 'in_app']);
  await audit(trx, post.workspace_id, 'post.publication_echec', post.id, { cause: 'reprise_terminee' }, now);
  report.failed.push(post.id);
}

const DISCONNECTED_DURING_SEND = 'Compte LinkedIn déconnecté pendant l’envoi, rien n’est parti : nouvelle validation nécessaire';
const NO_SLOT_FOR_RETRY = 'Aucun créneau libre n’a été trouvé pour ce post : choisissez-en un, puis réessayez la publication.';

/**
 * Dernier contrôle avant l'appel à LinkedIn, avec la règle unique de départ : la tentative a pu
 * attendre (pause, reconnexion, suspension, délai entre deux essais). Un marqueur ou une validation
 * périmée la renvoie en validation ; un créneau à venir ou hors des plages la remet dans la file.
 * Renvoie true si la tentative ne doit pas partir maintenant.
 */
async function holdAttempt(
  trx: Tx,
  post: PostRef &
    DepartureFacts & {
      readonly week_start: string;
      readonly account_display_name: string | null;
    },
  now: Date,
  report: PublicationReport,
  manual: { readonly block: PublicationBlock | null; readonly isRetry: boolean; readonly requeueWhenBlocked: true } | null = null,
): Promise<boolean> {
  // Déjà tentée sur ce créneau : c'est une relance, tenue aux plages autorisées.
  const tried = manual !== null ? manual.isRetry : (await trx.selectFrom('publish_attempts').select('id').where('post_id', '=', post.id).where('started_at', '>=', post.scheduled_at).limit(1).executeTakeFirst()) !== undefined;
  const { decision, calendar } = await departureOf(trx, post, now, { holdsSlot: true, isRetry: tried, block: manual?.block ?? null });
  if (decision.kind === 'send') return false;
  if (decision.kind === 'blocked') {
    // L'e-mail ne reste pas en file pendant un blocage : le post attend sa levée, validé.
    if (manual !== null) await requeueManual(trx, post, 'Départ retenu (compte, espace ou abonnement) : le post reprendra sa place dans la file', now);
    return true;
  }
  if (decision.kind === 'revalidate') {
    await sendBackForCause(trx, post, decision.cause, now);
    report.withdrawn.push(post.id);
    return true;
  }
  if (decision.kind === 'stop') {
    const message = decision.reason === 'evenement_passe' ? EVENT_PASSED_MESSAGE : NO_SLOT_FOR_RETRY;
    await transition(trx, post, { type: 'markFailed', message }, now, { publish_lease_until: null, next_publish_attempt_at: null, publish_resume_until: null, last_error: message, manual_send_id: null });
    const recipients = await alertRecipients(trx, post.workspace_id, post.account_id);
    await notify(trx, recipients, post.workspace_id, 'publication_erreur', { postId: post.id, message, uncertain: false }, ['email', 'in_app']);
    await audit(trx, post.workspace_id, 'post.publication_echec', post.id, { cause: decision.reason }, now);
    report.failed.push(post.id);
    return true;
  }
  const weekStart = weekStartOf(decision.at, calendar);
  const sameSlot = decision.at.getTime() === post.scheduled_at.getTime();
  await transition(
    trx,
    post,
    { type: 'requeue', reason: sameSlot ? 'Retour dans la file : il partira à son créneau' : `Départ manqué : ${describeSlot(post.scheduled_at, post.timezone)} → ${describeSlot(decision.at, post.timezone)}` },
    now,
    { scheduled_at: decision.at, week_start: weekStart, next_publish_attempt_at: null, publish_lease_until: null, publish_resume_until: null, last_error: null, published_manually: false, manual_send_id: null },
  );
  if (!sameSlot) {
    const moved = await decidersOrManagers(trx, post.workspace_id, post.account_id);
    await notify(
      trx,
      moved.userIds,
      post.workspace_id,
      'post_replanifie',
      { postId: post.id, accountName: post.account_display_name, from: post.scheduled_at.toISOString(), to: decision.at.toISOString(), movedToAnotherWeek: weekStart !== post.week_start, late: true, ...moved.extra },
      ['email', 'in_app'],
    );
  }
  report.moved.push(post.id);
  return true;
}

interface ClaimedAttempt {
  readonly attemptId: string;
  /** Début de la tentative : une déconnexion survenue depuis annule toute relance. */
  readonly startedAt: Date;
  readonly post: PostRef & { readonly account_id: string };
  readonly authorUrn: string;
  readonly accountName: string | null;
  readonly encryptedToken: Uint8Array | null;
  /** LNK-08 : le compte publie par un scénario du client. */
  readonly webhook: { readonly url: string; readonly secret: Uint8Array } | null;
  readonly body: string | null;
  /** Le premier commentaire validé, lu sous le verrou de la tentative. */
  readonly firstComment: string | null;
  readonly media: readonly { asset_id: string; storage_key: string; mime: string; alt_text: string | null; linkedin_urn: string | null; linkedin_urn_at: Date | null }[];
  /** M4 : sondage du post. */
  readonly poll: PublishPoll | null;
  /** M10 : relais d'un post de la page. `missing` : ce post n'est pas (ou plus) en ligne. */
  readonly reshare: { readonly urn: string } | { readonly missing: true } | null;
}

async function claimNextAttempt(deps: PublicationDeps, now: Date, report: PublicationReport): Promise<ClaimedAttempt | { readonly manualPostId: string } | { readonly heldPostId: string } | null> {
  const lease = deps.leaseMinutes ?? DEFAULT_LEASE_MINUTES;
  return asSystem(deps.db, async (trx) => {
    const post = await trx
      .selectFrom('posts as p')
      .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
      .innerJoin('workspaces as w', 'w.id', 'p.workspace_id')
      .leftJoin('post_versions as cv', 'cv.id', 'p.current_version_id')
      .select([
        'p.id',
        'p.workspace_id',
        'p.account_id',
        'p.status',
        'p.current_version_id',
        'p.scheduled_at',
        'p.must_publish_by',
        'p.week_start',
        'p.first_comment',
        'p.first_comment_has_markers',
        validationStaleSql.as('validation_stale'),
        visualNeedsReviewSql.as('visual_needs_review'),
        visualRequestOpenSql.as('visual_request_open'),
        'a.publish_mode as account_mode',
        'p.reshare_of_post_id',
        'p.poll',
        'a.display_name as account_display_name',
        'a.holder_user_id',
        'cv.body as current_body',
        'cv.has_blocking_markers',
        'w.timezone',
        'w.allowed_hours',
        'w.holidays_calendar',
        'w.slot_step_minutes',
        'w.max_posts_per_account_per_day',
        'w.min_gap_minutes',
        'w.max_posts_per_slot',
      ])
      .where('p.status', '=', 'en_publication')
      .where('p.next_publish_attempt_at', '<=', now)
      .where((eb) => eb.or([eb('p.publish_lease_until', 'is', null), eb('p.publish_lease_until', '<', now)]))
      // Compte en pause ou déconnecté, espace en pause : la tentative attend la reprise (RÈG-22).
      .where('w.status', '=', 'active')
      .where(accountIsPublishable)
      // Suspension de l'éditeur : les nouvelles tentatives attendent la réactivation.
      .where(workspaceNotSuspended('p.workspace_id'))
      // FAC-06 : idem pendant un impayé. RÈG-11 : jamais après l'événement.
      .where(workspaceNotBlockedByPayment('p.workspace_id', now))
      .where((eb) => eb.or([eb('p.must_publish_by', 'is', null), eb('p.must_publish_by', '>=', now)]))
      .orderBy('p.next_publish_attempt_at')
      .limit(1)
      .forUpdate('p')
      .skipLocked()
      .executeTakeFirst();
    if (post === undefined) return null;

    if (await holdAttempt(trx, post, now, report)) return { heldPostId: post.id };

    // PUB-09 : relance d'un compte passé en manuel : un nouvel e-mail, jamais l'API.
    if (post.account_mode === 'manual') {
      await trx.updateTable('posts').set({ next_publish_attempt_at: null, publish_lease_until: null, published_manually: true }).where('id', '=', post.id).execute();
      await queueManualEmail(trx, { ...post, body: post.current_body, display_name: post.account_display_name }, now);
      return { manualPostId: post.id };
    }

    const last = await trx
      .selectFrom('publish_attempts')
      .select((eb) => eb.fn.max('attempt').as('attempt'))
      .where('post_id', '=', post.id)
      .executeTakeFirst();
    const attempt = (last?.attempt ?? 0) + 1;

    await trx
      .updateTable('posts')
      .set({ publish_lease_until: addMinutes(now, lease), next_publish_attempt_at: null })
      .where('id', '=', post.id)
      .execute();
    const attemptRow = await trx
      .insertInto('publish_attempts')
      .values({ workspace_id: post.workspace_id, post_id: post.id, attempt, idempotency_key: `${post.id}:${attempt}`, started_at: now })
      .returning('id')
      .executeTakeFirstOrThrow();

    const account = await trx
      .selectFrom('social_accounts as a')
      .leftJoin('social_tokens as t', 't.account_id', 'a.id')
      .leftJoin('account_webhooks as h', 'h.account_id', 'a.id')
      .select(['a.external_urn', 'a.display_name', 'a.publish_mode', 't.access_token_enc', 'h.url as webhook_url', 'h.secret_enc as webhook_secret'])
      .where('a.id', '=', post.account_id)
      .executeTakeFirstOrThrow();
    const version =
      post.current_version_id === null
        ? undefined
        : await trx.selectFrom('post_versions').select('body').where('id', '=', post.current_version_id).executeTakeFirst();
    const media = await trx
      .selectFrom('post_media as pm')
      .innerJoin('media_assets as m', 'm.id', 'pm.asset_id')
      .select(['pm.asset_id', 'm.storage_key', 'm.mime', 'pm.alt_text', 'pm.linkedin_urn', 'pm.linkedin_urn_at'])
      .where('pm.post_id', '=', post.id)
      .orderBy('pm.position')
      .execute();
    const parent =
      post.reshare_of_post_id === null
        ? null
        : await trx.selectFrom('posts').select(['status', 'external_post_urn']).where('id', '=', post.reshare_of_post_id).executeTakeFirst();
    const reshare = post.reshare_of_post_id === null ? null : parent?.status === 'publie' && parent.external_post_urn !== null ? { urn: parent.external_post_urn } : { missing: true as const };

    return {
      attemptId: attemptRow.id,
      startedAt: now,
      post,
      authorUrn: account.external_urn,
      accountName: account.display_name,
      encryptedToken: account.access_token_enc,
      webhook: account.publish_mode === 'webhook' && account.webhook_url !== null && account.webhook_secret !== null ? { url: account.webhook_url, secret: account.webhook_secret } : null,
      body: version?.body ?? null,
      firstComment: post.first_comment,
      media,
      reshare,
      poll: pollOf(post.poll),
    };
  });
}

/** Échec survenu chez nous, avant tout appel à LinkedIn : le post n'existe sûrement pas. */
function localFailure(message: string, retryable: boolean, kind: LinkedInError['kind'] = 'invalid', code: string | null = null): LinkedInError {
  return new LinkedInError({
    kind: retryable ? 'network' : kind,
    phase: 'image_upload',
    outcome: 'not_created',
    code,
    message,
  });
}

/** Fichier disparu : échec définitif, avec l'action à faire. Stockage en panne : nouvel essai. */
function mediaFailure(error: unknown): LinkedInError {
  const detail = error instanceof Error ? error.message : String(error);
  return error instanceof MediaNotFoundError
    ? localFailure(`Image introuvable : ${detail}`, false, 'invalid', MEDIA_MISSING_CODE)
    : localFailure(`Image illisible : ${detail}`, true, 'network', MEDIA_UNAVAILABLE_CODE);
}

async function processNextAttempt(deps: PublicationDeps, clock: () => Date, report: PublicationReport): Promise<boolean> {
  const claimed = await claimNextAttempt(deps, clock(), report);
  if (claimed === null) return false;
  if ('heldPostId' in claimed) return true;
  if ('manualPostId' in claimed) {
    report.manual.push(claimed.manualPostId);
    return true;
  }

  let outcome: { ok: true; postUrn: string | null; url: string | null } | { ok: false; error: LinkedInError };
  const prepared = claimed.webhook === null ? await prepare(deps, claimed) : await prepareWebhook(deps, claimed);
  const exclusive = claimed.poll !== null || claimed.media.some((item) => item.mime === 'video/mp4');
  if (claimed.webhook !== null && exclusive) {
    // M4 : un scénario Make reçoit du texte et des images ; vidéo et sondage passent par l'API.
    outcome = { ok: false, error: localFailure('Vidéo ou sondage impossible par un webhook', false, 'invalid', FORMAT_NEEDS_API_CODE) };
  } else if (claimed.reshare !== null && ('missing' in claimed.reshare || claimed.webhook !== null)) {
    // M10 : un relais part seulement par l'API, et seulement si le post de la page est en ligne.
    outcome = {
      ok: false,
      error:
        'missing' in claimed.reshare
          ? localFailure('Post de la page à relayer absent de LinkedIn', false, 'invalid', RESHARE_PARENT_MISSING_CODE)
          : localFailure('Relais impossible par un webhook', false, 'invalid', RESHARE_NEEDS_API_CODE),
    };
  } else if (!prepared.ok) {
    outcome = prepared;
  } else if (claimed.webhook !== null) {
    outcome = await sendToWebhook(deps, claimed, claimed.webhook, prepared.text, prepared.images, clock());
  } else {
    try {
      const result = await deps.linkedin.publish('token' in prepared ? String(prepared.token) : '', {
        authorUrn: claimed.authorUrn,
        text: prepared.text,
        images: prepared.images,
        ...('document' in prepared && prepared.document !== undefined && { document: prepared.document as { bytes: Uint8Array; title: string } }),
        ...(claimed.reshare !== null && 'urn' in claimed.reshare && { reshareOf: claimed.reshare.urn }),
        ...('video' in prepared && prepared.video !== undefined && { video: prepared.video as NonNullable<PublishRequest['video']> }),
        ...(claimed.poll !== null && { poll: claimed.poll }),
      });
      outcome = { ok: true, ...result };
    } catch (error) {
      // Une erreur inattendue du client peut survenir après l'envoi : issue incertaine.
      outcome = {
        ok: false,
        error:
          error instanceof LinkedInError
            ? error
            : new LinkedInError({ kind: 'server', phase: 'post_create', outcome: 'unknown', message: String(error), cause: error }),
      };
    }
  }

  const finishedAt = clock();
  if (outcome.ok) {
    await recordSuccess(deps, claimed, outcome, finishedAt, report);
    // PUB-07 : premier commentaire, par l'API seulement ; son échec ne touche pas au post.
    const token = claimed.webhook === null && prepared.ok && 'token' in prepared ? String(prepared.token) : null;
    await postFirstComment(deps, claimed, token, outcome.postUrn, outcome.url, clock());
  } else await recordFailure(deps, claimed, outcome.error, finishedAt, report);
  return true;
}

/**
 * Depuis le début de cet envoi, le compte a-t-il été déconnecté, ou le compte, l'espace ou le
 * service mis en pause ? Le commentaire est un second envoi : la même règle l'arrête.
 */
async function commentHeldBack(deps: PublicationDeps, claimed: ClaimedAttempt, now: Date): Promise<boolean> {
  return asSystem(deps.db, async (trx) => {
    const account = await trx.selectFrom('social_accounts').select(['status', 'publish_mode', 'disconnected_at']).where('id', '=', claimed.post.account_id).executeTakeFirstOrThrow();
    if (account.disconnected_at !== null && account.disconnected_at.getTime() >= claimed.startedAt.getTime()) return true;
    if (accountBlock(account.status, account.publish_mode) !== null) return true;
    return ((await workspaceBlocks(trx, [claimed.post.workspace_id], now)).get(claimed.post.workspace_id) ?? null) !== null;
  });
}

const COMMENT_HELD_BACK = 'Le compte ou l’espace a été arrêté juste après la publication : ajoutez le commentaire à la main si vous le souhaitez.';

/** PUB-07 : un commentaire qui n'a pas pu partir est signalé, avec le texte à poster à la main. */
async function postFirstComment(deps: PublicationDeps, claimed: ClaimedAttempt, token: string | null, postUrn: string | null, url: string | null, now: Date): Promise<void> {
  // Le commentaire qui part est celui qui a été validé avec le post.
  const text = claimed.firstComment?.trim();
  if (!text) return;
  let status: 'posted' | 'failed' | 'skipped' = 'posted';
  let error: string | null = null;
  if (deps.linkedin.comment === undefined || token === null || postUrn === null) {
    status = 'skipped';
    error = 'Le commentaire ne peut pas partir automatiquement pour ce compte.';
  } else if (await commentHeldBack(deps, claimed, now)) {
    status = 'skipped';
    error = COMMENT_HELD_BACK;
  } else {
    try {
      await deps.linkedin.comment(token, { postUrn, actorUrn: claimed.authorUrn, text });
    } catch (e) {
      status = 'failed';
      error = e instanceof LinkedInError ? describeForUser(e) : String(e);
    }
  }
  await asSystem(deps.db, async (trx) => {
    await trx.updateTable('posts').set({ first_comment_status: status, first_comment_error: error }).where('id', '=', claimed.post.id).execute();
    if (status === 'posted') return;
    const { userIds } = await decidersOrManagers(trx, claimed.post.workspace_id, claimed.post.account_id);
    await notify(trx, userIds, claimed.post.workspace_id, 'commentaire_echec', { postId: claimed.post.id, accountName: claimed.accountName, comment: text, url }, ['email', 'in_app']);
  });
}

async function prepare(
  deps: PublicationDeps,
  claimed: ClaimedAttempt,
): Promise<
  { ok: true; token: string; text: string; images: PublishImage[]; document?: { bytes: Uint8Array; title: string }; video?: NonNullable<PublishRequest['video']> } | { ok: false; error: LinkedInError }
> {
  if (claimed.encryptedToken === null) {
    return { ok: false, error: localFailure('Aucune connexion LinkedIn enregistrée pour ce compte', false, 'auth') };
  }
  let token: string;
  try {
    token = deps.cipher.decrypt(claimed.encryptedToken, claimed.post.account_id);
  } catch {
    return { ok: false, error: localFailure('Connexion LinkedIn illisible : reconnectez le compte', false, 'auth') };
  }
  if (claimed.body === null) return { ok: false, error: localFailure('Le post n’a pas de texte', false) };

  const images: PublishImage[] = [];
  let document: { bytes: Uint8Array; title: string } | undefined;
  let video: NonNullable<PublishRequest['video']> | undefined;
  try {
    for (const item of claimed.media) {
      const bytes = await deps.media.read(item.storage_key);
      // M4 : vidéo du client, seule sur le post.
      if (item.mime === 'video/mp4') {
        // Déjà envoyée par un essai précédent : LinkedIn la garde, elle n'est pas renvoyée.
        const keep = async (urn: string) => {
          await asSystem(deps.db, (trx) => trx.updateTable('post_media').set({ linkedin_urn: urn, linkedin_urn_at: (deps.clock ?? (() => new Date()))() }).where('post_id', '=', claimed.post.id).where('asset_id', '=', item.asset_id).execute());
        };
        video = {
          bytes,
          ...(item.alt_text !== null && { title: item.alt_text }),
          ...(item.linkedin_urn !== null && item.linkedin_urn_at !== null && { uploaded: { urn: item.linkedin_urn, at: item.linkedin_urn_at } }),
          onUploaded: keep,
        };
        continue;
      }
      // VIS-10 : carrousel PDF, publié comme document.
      if (item.mime === 'application/pdf') {
        document = { bytes, title: item.alt_text ?? 'Carrousel' };
        continue;
      }
      images.push({
        bytes,
        mime: item.mime as LinkedInImageMime,
        ...(item.alt_text === null ? {} : { altText: item.alt_text }),
      });
    }
  } catch (error) {
    return { ok: false, error: mediaFailure(error) };
  }
  if (video !== undefined || claimed.poll !== null) return { ok: true, token, text: claimed.body, images: [], ...(video !== undefined && { video }) };
  return { ok: true, token, text: claimed.body, images: document === undefined ? images : [], ...(document !== undefined && { document }) };
}

/** LNK-08 : texte et images, sans jeton LinkedIn. */
async function prepareWebhook(
  deps: PublicationDeps,
  claimed: ClaimedAttempt,
): Promise<{ ok: true; text: string; images: PublishImage[] } | { ok: false; error: LinkedInError }> {
  if (claimed.body === null) return { ok: false, error: localFailure('Le post n’a pas de texte', false) };
  const images: PublishImage[] = [];
  try {
    for (const item of claimed.media) {
      images.push({ bytes: await deps.media.read(item.storage_key), mime: item.mime as LinkedInImageMime, ...(item.alt_text === null ? {} : { altText: item.alt_text }) });
    }
  } catch (error) {
    return { ok: false, error: mediaFailure(error) };
  }
  return { ok: true, text: claimed.body, images };
}

/**
 * LNK-08 : envoi du post validé au webhook du client (Make, Zapier, n8n…), signé :
 * en-tête X-Signature « t=<secondes>,v1=<HMAC-SHA256 hex de "t.corps"> ». Réponse 2xx :
 * publié (avec l'URN et le lien LinkedIn si le scénario les renvoie en JSON). Pas de
 * réponse ou 5xx : issue incertaine, comme pour LinkedIn (aucune nouvelle tentative).
 */
async function sendToWebhook(
  deps: PublicationDeps,
  claimed: ClaimedAttempt,
  webhook: { url: string; secret: Uint8Array },
  text: string,
  images: readonly PublishImage[],
  now: Date,
): Promise<{ ok: true; postUrn: string | null; url: string | null } | { ok: false; error: LinkedInError }> {
  let secret: string;
  try {
    secret = deps.cipher.decrypt(webhook.secret, `webhook:${claimed.post.account_id}`);
  } catch {
    return { ok: false, error: localFailure('Secret du webhook illisible : enregistrez de nouveau l’adresse du webhook', false) };
  }
  const body = JSON.stringify({
    event: 'post.a_publier',
    postId: claimed.post.id,
    idempotencyKey: claimed.attemptId,
    account: { id: claimed.post.account_id, name: claimed.accountName, urn: claimed.authorUrn },
    text,
    images: images.map((i, index) => ({ position: index + 1, mime: i.mime, altText: i.altText ?? null, base64: Buffer.from(i.bytes).toString('base64') })),
    sentAt: now.toISOString(),
  });
  const t = Math.floor(now.getTime() / 1000);
  const signature = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  let response: Response;
  try {
    response = await (deps.fetch ?? globalThis.fetch)(webhook.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${signature}`, 'x-idempotency-key': claimed.attemptId },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    return { ok: false, error: new LinkedInError({ kind: 'network', phase: 'post_create', outcome: 'unknown', message: `Webhook injoignable ou sans réponse : ${error instanceof Error ? error.message : String(error)}` }) };
  }
  if (!response.ok) {
    const uncertain = response.status >= 500;
    return {
      ok: false,
      error: new LinkedInError({ kind: uncertain ? 'server' : 'invalid', phase: 'post_create', outcome: uncertain ? 'unknown' : 'not_created', status: response.status, message: `Le webhook a répondu ${response.status}` }),
    };
  }
  const json = (await response.json().catch(() => ({}))) as { urn?: unknown; url?: unknown };
  const urn = typeof json.urn === 'string' && /^urn:li:(share|ugcPost):\d+$/.test(json.urn) ? json.urn : null;
  const url = typeof json.url === 'string' && /^https:\/\/(www\.)?linkedin\.com\//.test(json.url) ? json.url : null;
  return { ok: true, postUrn: urn, url };
}

async function recordSuccess(
  deps: PublicationDeps,
  claimed: ClaimedAttempt,
  result: { postUrn: string | null; url: string | null },
  at: Date,
  report: PublicationReport,
) {
  await asSystem(deps.db, async (trx) => {
    await trx
      .updateTable('publish_attempts')
      .set({ finished_at: at, outcome: 'published', http_status: 201 })
      .where('id', '=', claimed.attemptId)
      .execute();
    await transition(trx, claimed.post, { type: 'markPublished' }, at, {
      published_at: at,
      external_post_urn: result.postUrn,
      external_post_url: result.url,
      // LNK-08 : publié par le scénario du client, sans identifiant LinkedIn connu.
      published_manually: result.postUrn === null,
      publish_lease_until: null,
      next_publish_attempt_at: null,
      publish_resume_until: null,
      last_error: null,
    });
    const holder = await trx.selectFrom('social_accounts').select('holder_user_id').where('id', '=', claimed.post.account_id).executeTakeFirst();
    if (holder?.holder_user_id) {
      await notify(trx, [holder.holder_user_id], claimed.post.workspace_id, 'post_publie', { postId: claimed.post.id, url: result.url }, ['in_app']);
    }
    // Messagerie d'équipe : le post publié, à relayer par l'équipe.
    await enqueueTeamChat(trx, claimed.post.workspace_id, 'publies', { postId: claimed.post.id, url: result.url });
    await audit(trx, claimed.post.workspace_id, 'post.publie', claimed.post.id, { postUrn: result.postUrn }, at);
  });
  report.published.push(claimed.post.id);
}

async function recordFailure(
  deps: PublicationDeps,
  claimed: ClaimedAttempt,
  error: LinkedInError,
  at: Date,
  report: PublicationReport,
) {
  await asSystem(deps.db, async (trx) => {
    await trx
      .updateTable('publish_attempts')
      .set({
        finished_at: at,
        outcome: error.outcome,
        http_status: error.status,
        error_code: error.code ?? error.kind,
        error_message: error.message,
      })
      .where('id', '=', claimed.attemptId)
      .execute();

    const current = await trx
      .selectFrom('posts')
      .select(['id', 'workspace_id', 'status', 'publish_retries_left', 'publish_resume_until', 'must_publish_by'])
      .where('id', '=', claimed.post.id)
      .forUpdate()
      .executeTakeFirstOrThrow();

    // LNK-05 : déconnecté pendant cet envoi, sans rien créer sur LinkedIn. Aucune relance ne
    // survit, même si le compte a été reconnecté entre-temps.
    const account = await trx.selectFrom('social_accounts').select(['disconnected_at', 'holder_user_id']).where('id', '=', claimed.post.account_id).executeTakeFirstOrThrow();
    if (error.outcome === 'not_created' && account.disconnected_at !== null && account.disconnected_at.getTime() >= claimed.startedAt.getTime()) {
      const unsent = { ...current, account_id: claimed.post.account_id };
      if (account.holder_user_id === null) {
        await transition(trx, unsent, { type: 'stopRetry', reason: 'compte_deconnecte' }, at, { publish_lease_until: null, next_publish_attempt_at: null, publish_resume_until: null });
      } else {
        await sendBackToValidation(trx, unsent, DISCONNECTED_DURING_SEND, 'deconnexion', at);
      }
      report.withdrawn.push(current.id);
      return;
    }

    // M4 : vidéo encore en traitement chez LinkedIn, rien de créé : l'essai revient dans deux
    // minutes avec la vidéo déjà envoyée, sans entamer les relances ni prévenir personne, tant
    // que le traitement reste dans des durées normales.
    if (error.code === MEDIA_PROCESSING_CODE && error.outcome === 'not_created') {
      const video = await trx.selectFrom('post_media').select('linkedin_urn_at').where('post_id', '=', current.id).where('linkedin_urn_at', 'is not', null).executeTakeFirst();
      const next = addMinutes(at, VIDEO_PROCESSING_RETRY_MINUTES);
      const inTime = current.must_publish_by === null || next.getTime() <= current.must_publish_by.getTime();
      if (video?.linkedin_urn_at != null && at.getTime() - video.linkedin_urn_at.getTime() < VIDEO_PROCESSING_MAX_MINUTES * 60_000 && inTime) {
        await trx.updateTable('posts').set({ next_publish_attempt_at: next, publish_lease_until: null }).where('id', '=', current.id).execute();
        report.retryScheduled.push(current.id);
        return;
      }
    }

    // Limite d'appels : les quotas repartent à minuit UTC, inutile d'insister avant.
    const delay = error.kind === 'rate_limit' ? undefined : RETRY_DELAYS_MINUTES[RETRY_DELAYS_MINUTES.length - current.publish_retries_left];
    if (error.retryable && current.publish_retries_left > 0 && delay !== undefined) {
      await trx
        .updateTable('posts')
        .set({
          publish_retries_left: current.publish_retries_left - 1,
          next_publish_attempt_at: addMinutes(at, delay),
          publish_lease_until: null,
          last_error: describeForUser(error),
        })
        .where('id', '=', current.id)
        .execute();
      report.retryScheduled.push(current.id);
      return;
    }

    // Échec certain et passager : le post repart seul, l'alerte n'est envoyée qu'une fois.
    if (error.retryable) {
      const windowEnd = addMinutes(at, RECOVERY_WINDOW_HOURS * 60);
      const eventEnd = current.must_publish_by ?? windowEnd;
      const deadline = current.publish_resume_until ?? new Date(Math.min(windowEnd.getTime(), eventEnd.getTime()));
      const next = error.kind === 'rate_limit' ? afterRateLimitReset(at) : addMinutes(at, RECOVERY_EVERY_MINUTES);
      if (next.getTime() <= deadline.getTime()) {
        const recovery = describeRecovery(error);
        const firstFailure = current.publish_resume_until === null;
        await transition(
          trx,
          current,
          { type: 'markFailed', message: recovery },
          at,
          { publish_lease_until: null, next_publish_attempt_at: next, publish_resume_until: deadline, last_error: recovery },
          { recordHistory: firstFailure },
        );
        if (firstFailure) {
          const recipients = await alertRecipients(trx, current.workspace_id, claimed.post.account_id);
          await notify(trx, recipients, current.workspace_id, 'publication_erreur', { postId: current.id, message: recovery, uncertain: false, resumes: true }, ['email', 'in_app']);
          await audit(trx, current.workspace_id, 'post.publication_reprise_programmee', current.id, { kind: error.kind, status: error.status, next: next.toISOString() }, at);
        }
        report.failed.push(current.id);
        return;
      }
    }

    const message = describeFinalFailure(error);
    await transition(trx, current, { type: 'markFailed', message }, at, {
      publish_lease_until: null,
      next_publish_attempt_at: null,
      publish_resume_until: null,
      last_error: message,
    });
    if (error.kind === 'auth') {
      // Le jeton ne fonctionne plus : les autres posts du compte attendront la reconnexion, et le
      // refus reste mémorisé : seule une reconnexion le lève (LNK-04).
      await trx.updateTable('social_accounts').set({ status: 'expired' }).where('id', '=', claimed.post.account_id).where('status', '<>', 'revoked').execute();
      const revoked = await trx
        .updateTable('social_tokens')
        .set({ revoked_at: at, expiry_alerts_sent: ['j14', 'j3', 'j0'] })
        .where('account_id', '=', claimed.post.account_id)
        .where('revoked_at', 'is', null)
        .executeTakeFirst();
      if (revoked.numUpdatedRows > 0n) {
        const recipients = await alertRecipients(trx, current.workspace_id, claimed.post.account_id);
        await notify(trx, recipients, current.workspace_id, 'connexion_expiree', { accountId: claimed.post.account_id, accountName: claimed.accountName, revoked: true }, ['email', 'in_app']);
      }
    }
    const uncertain = error.outcome === 'unknown';
    const recipients = await alertRecipients(trx, current.workspace_id, claimed.post.account_id);
    await notify(trx, recipients, current.workspace_id, 'publication_erreur', { postId: current.id, message, uncertain }, ['email', 'in_app']);
    await audit(trx, current.workspace_id, uncertain ? 'post.publication_incertaine' : 'post.publication_echec', current.id, {
      kind: error.kind,
      status: error.status,
      code: error.code,
    }, at);
    (uncertain ? report.uncertain : report.failed).push(current.id);
  });
}

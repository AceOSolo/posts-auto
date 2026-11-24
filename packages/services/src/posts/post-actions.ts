/**
 * Actions d'une personne sur un post (section 5.9 : VAL-02, VAL-03, VAL-08, PUB-04).
 *
 * Chaque action :
 * 1. charge le post sous l'identité de la personne (RLS) : invisible = introuvable ;
 * 2. calcule ses droits (titulaire, délégué, rôle) ;
 * 3. applique la règle du moteur (@posts-auto/core) ;
 * 4. enregistre statut, décision, historique et journal d'audit dans la même transaction.
 */
import {
  type PostCommand,
  type PostStatus,
  type RefusalReason,
  SLOT_OCCUPYING_STATUSES,
  type SlotContext,
  accountBlock,
  addMinutes,
  applyPostCommand,
  characterCount,
  checkManualSlot,
  departureForValidatedPost,
  hasBlockingMarkers,
  mayOverrideValidation,
  onTextEdited,
  type SendWaitCause,
} from '@posts-auto/core';
import { type DB, type Database, type Tx, asSystem, asUser, calendarOf, slotRulesOf, weekStartOf } from '@posts-auto/db';
import { type Updateable, sql } from 'kysely';
import { type Access, canEditPost, canReschedulePost, loadAccess } from '../access.ts';
import { isOrgSuspended } from '../admin/suspension.ts';
import { isPublicationBlockedByPayment } from '../billing/allowance.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { assertContentUnchanged, currentContentStamp } from './content-stamp.ts';
import { normalizeLinkedInPostUrl } from './linkedin-url.ts';
import { lastAttemptOutcome, refuseReviewWhileUncertain } from './post-media.ts';
import { sendFailedPostBackToValidation } from './revalidation.ts';
import { decideRetry, isValidationStale, postponedRetry, recoverSlot, refusingSlotRace } from './slot-recovery.ts';
import { uncertainOrderRecipient } from './uncertain-order.ts';
import { hasRenderedVisual, keepVisualForVersion, needsVisualReview } from './visual-review.ts';

const MAX_BODY_LENGTH = 3000;
/** Un second clic sur « Valider » dans ce délai est le même geste : il réussit sans rien refaire. */
export const SAME_DECISION_WINDOW_MS = 60_000;
const VALIDATED_STATUSES: ReadonlySet<PostStatus> = new Set<PostStatus>(['valide', 'en_publication', 'publie']);
/** Un refus se rattrape : la reprise attend au moins ce délai avant de remplacer le post. */
export const REFUSAL_UNDO_SECONDS = 60;
const afterUndoWindow = (now: Date) => new Date(now.getTime() + REFUSAL_UNDO_SECONDS * 1000);

interface LoadedPost {
  readonly id: string;
  readonly workspace_id: string;
  readonly account_id: string;
  readonly status: PostStatus;
  readonly scheduled_at: Date;
  readonly must_publish_by: Date | null;
  /** Marqueur dans le texte ou dans le premier commentaire : l'un comme l'autre part sur LinkedIn. */
  readonly has_blocking_markers: boolean;
  readonly current_version_id: string | null;
  readonly first_comment: string | null;
  readonly decided_by: string | null;
  readonly decided_at: Date | null;
  readonly published_manually: boolean;
  readonly next_publish_attempt_at: Date | null;
}

async function loadPost(trx: Tx, postId: string): Promise<LoadedPost> {
  const post = await trx
    .selectFrom('posts as p')
    .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
    .select([
      'p.id',
      'p.workspace_id',
      'p.account_id',
      'p.status',
      'p.scheduled_at',
      'p.must_publish_by',
      'p.current_version_id',
      'p.first_comment',
      'p.decided_by',
      'p.decided_at',
      'p.published_manually',
      'p.next_publish_attempt_at',
      'p.first_comment_has_markers',
      'v.has_blocking_markers',
    ])
    .where('p.id', '=', postId)
    .forUpdate('p')
    .executeTakeFirst();
  if (post === undefined) throw new NotFoundError('Post');
  return { ...post, has_blocking_markers: (post.has_blocking_markers ?? true) || post.first_comment_has_markers };
}

async function slotContext(trx: Tx, workspaceId: string, now: Date): Promise<SlotContext> {
  const ws = await trx
    .selectFrom('workspaces')
    .select([
      'timezone',
      'allowed_hours',
      'holidays_calendar',
      'slot_step_minutes',
      'max_posts_per_account_per_day',
      'min_gap_minutes',
      'max_posts_per_slot',
    ])
    .where('id', '=', workspaceId)
    .executeTakeFirstOrThrow();
  const occupied = await trx
    .selectFrom('posts')
    .select(['id as postId', 'account_id as accountId', 'scheduled_at as at'])
    .where('workspace_id', '=', workspaceId)
    .where('status', 'in', [...SLOT_OCCUPYING_STATUSES])
    .where('scheduled_at', '>=', addMinutes(now, -24 * 60))
    .where('scheduled_at', '<=', addMinutes(now, 35 * 24 * 60))
    .execute();
  return { calendar: calendarOf(ws), rules: slotRulesOf(ws), occupied };
}

async function audit(trx: Tx, access: Access, workspaceId: string, action: string, postId: string, details: Record<string, unknown>, at: Date) {
  const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow();
  await trx
    .insertInto('audit_log')
    .values({
      org_id: ws.org_id,
      workspace_id: workspaceId,
      actor_user_id: access.userId,
      actor_kind: 'user',
      action,
      entity: 'post',
      entity_id: postId,
      details: JSON.stringify(details),
      at,
    })
    .execute();
}

async function applyAndRecord(
  trx: Tx,
  post: LoadedPost,
  access: Access,
  command: PostCommand,
  at: Date,
  extra: Updateable<DB['posts']> = {},
): Promise<PostStatus> {
  const result = applyPostCommand({ status: post.status, hasBlockingMarkers: post.has_blocking_markers }, command, access.actor, at);
  if (!result.ok) {
    if (result.error === 'actor_not_allowed') throw new ForbiddenError(command.type);
    throw new RefusedError(result.error, refusalMessage(result.error));
  }
  const decision = result.decision
    ? {
        decided_by: result.decision.decidedBy,
        decided_at: result.decision.decidedAt,
        decided_as_delegate: result.decision.asDelegate,
        decision_note: result.decision.note,
      }
    : {};
  await trx
    .updateTable('posts')
    .set({ ...extra, ...decision, status: result.status })
    .where('id', '=', post.id)
    .execute();
  await trx
    .insertInto('post_status_history')
    .values({
      workspace_id: post.workspace_id,
      post_id: post.id,
      from_status: result.change.from,
      to_status: result.change.to,
      actor_kind: 'user',
      actor_user_id: access.userId,
      reason: result.change.reason,
      at,
    })
    .execute();
  return result.status;
}

function refusalMessage(code: string): string {
  switch (code) {
    case 'blocking_markers':
      return 'Le texte contient encore [À COMPLÉTER] ou [À VÉRIFIER] : complétez-le avant de valider.';
    case 'note_required':
      return 'Indiquez ce qu’il faut modifier.';
    case 'details_required':
      return 'Précisez le motif du refus.';
    case 'transition_not_allowed':
      return 'Cette action n’est plus possible pour ce post (son statut a changé).';
    default:
      return 'Action impossible.';
  }
}

/**
 * `contentStamp` : ce que la personne a sous les yeux ; un contenu différent est refusé.
 * `keepVisual` : elle a vu que l'image n'a pas suivi le texte, ou qu'elle porte un défaut, et la garde.
 */
export type Decision =
  | { readonly type: 'validate'; readonly contentStamp?: string; readonly keepVisual?: boolean }
  | { readonly type: 'requestChanges'; readonly note: string; readonly contentStamp?: string }
  | { readonly type: 'refuse'; readonly reason: RefusalReason; readonly details?: string; readonly contentStamp?: string };

export interface DecisionOutcome {
  readonly status: PostStatus;
  /** Créneau de départ après la décision (peut avoir changé : RÈG-06). */
  readonly scheduledAt: Date;
  /** Départ immédiat (validation après le créneau, RÈG-06). */
  readonly departsNow: boolean;
  /** Cette décision a remplacé une validation : le post ne partira pas. */
  readonly overrodeValidation?: true;
}

const OVERRIDABLE: ReadonlySet<PostStatus> = new Set<PostStatus>(['valide', 'en_publication', 'erreur']);

/**
 * Un envoi a-t-il commencé ? Un e-mail de publication manuelle encore en file n'est pas parti : une
 * décision prise avant l'inscription de son intention d'envoi l'emporte. Ensuite, comme pour
 * LinkedIn, une tentative est en cours et la décision reçoit la raison exacte.
 */
async function isBeingSent(trx: Tx, post: LoadedPost): Promise<boolean> {
  if (post.status !== 'en_publication') return false;
  const running = await trx.selectFrom('publish_attempts').select('id').where('post_id', '=', post.id).where('finished_at', 'is', null).executeTakeFirst();
  return running !== undefined;
}

/**
 * Tant que le post n'est pas parti, le refus ou la demande de modification du titulaire l'emporte
 * sur une validation. Quand ce n'est plus possible, la personne reçoit la raison exacte.
 */
async function overrideValidation(trx: Tx, post: LoadedPost, access: Access, decision: Exclude<Decision, { type: 'validate' }>, now: Date): Promise<DecisionOutcome> {
  if (!mayOverrideValidation(access.relation, access.userId, post.decided_by)) {
    throw new RefusedError('deja_valide', 'Ce post vient d’être validé : il partira à son créneau, sauf si la validation est retirée.');
  }
  if (await isBeingSent(trx, post)) {
    throw new RefusedError('envoi_en_cours', post.published_manually ? 'L’e-mail de publication est en cours d’envoi : ce post ne peut plus être arrêté.' : 'L’envoi à LinkedIn a déjà commencé : ce post ne peut plus être arrêté.');
  }
  // Seul un échec en cours peut être incertain : un post remis en file a déjà été vérifié.
  if (post.status === 'erreur') await refuseReviewWhileUncertain(trx, post.id);
  const command: PostCommand =
    decision.type === 'refuse'
      ? { type: 'overrideRefuse', reason: decision.reason, ...(decision.details === undefined ? {} : { details: decision.details }) }
      : { type: 'overrideRequestChanges', note: decision.note };
  const status = await applyAndRecord(trx, post, access, command, now, {
    next_publish_attempt_at: null,
    publish_lease_until: null,
    publish_resume_until: null,
    last_error: null,
    reminders_sent: [],
    published_manually: false,
    manual_send_id: null,
    rework_attempts: 0,
    rework_retry_at: decision.type === 'refuse' ? afterUndoWindow(now) : null,
  });
  await audit(trx, access, post.workspace_id, `post.${decision.type}`, post.id, { asDelegate: access.relation === 'delegate', afterValidation: true, from: post.status }, now);
  await sql`select app.notify_validation_overridden(${post.id}::uuid, ${status})`.execute(trx);
  return { status, scheduledAt: post.scheduled_at, departsNow: false, overrodeValidation: true };
}

/**
 * Valider un post dont l'image n'a pas suivi le texte, porte un défaut ou a été écartée par une
 * demande de nouveau visuel demande de l'avoir vu. En préparation, personne ne peut décider ; après
 * un échec ou pendant une suspension de l'IA, la personne garde expressément l'image, ce qui clôt
 * la demande, ou laisse la demande ouverte : rien ne part sans cette décision.
 */
async function settleVisualReview(trx: Tx, post: LoadedPost, access: Access, decision: Extract<Decision, { type: 'validate' }>, now: Date): Promise<void> {
  const request = await trx.selectFrom('visual_tasks').select(['failed_at', 'held_at']).where('post_id', '=', post.id).forUpdate().executeTakeFirst();
  if (request !== undefined && request.failed_at === null && request.held_at === null) throw new RefusedError('visuel_en_preparation', 'Un nouveau visuel est en préparation : il arrive dans une à deux minutes.');
  const needsReview = post.current_version_id !== null && (await needsVisualReview(trx, post.id));
  if (request === undefined && !needsReview) return;
  if (decision.keepVisual !== true) throw new RefusedError('visuel_a_revoir', 'L’image de ce post est à revoir : refaites-la ou gardez-la avant de valider.');
  if (request !== undefined) await trx.deleteFrom('visual_tasks').where('post_id', '=', post.id).execute();
  if (post.current_version_id !== null) await keepVisualForVersion(trx, post.id, post.current_version_id);
  await trx
    .insertInto('post_status_history')
    .values({ workspace_id: post.workspace_id, post_id: post.id, from_status: post.status, to_status: post.status, actor_kind: 'user', actor_user_id: access.userId, reason: 'Image gardée telle quelle après relecture', at: now })
    .execute();
  await audit(trx, access, post.workspace_id, 'post.visuel_garde', post.id, { versionId: post.current_version_id }, now);
}

/** VAL-02 : valider, demander une modification ou refuser. */
export async function decidePost(db: Database, userId: string, postId: string, decision: Decision, now: Date): Promise<DecisionOutcome> {
  return asUser(db, userId, (trx) => decidePostInTransaction(trx, userId, postId, decision, now));
}

/**
 * La décision, dans une transaction ouverte sous l'identité de la personne. Le lien de validation
 * l'appelle en tenant déjà le verrou du post : ce qu'il a lu reste vrai jusqu'à la décision.
 */
export async function decidePostInTransaction(trx: Tx, userId: string, postId: string, decision: Decision, now: Date): Promise<DecisionOutcome> {
  const post = await loadPost(trx, postId);
  const access = await loadAccess(trx, userId, post.workspace_id, post.account_id);

  if (access.relation !== 'none') {
    const unchanged = decision.contentStamp === undefined || decision.contentStamp === (await currentContentStamp(trx, post));
    // Double clic : la même personne vient de valider ce même contenu, rien à refaire.
    const justValidated =
      decision.type === 'validate' &&
      VALIDATED_STATUSES.has(post.status) &&
      post.decided_by === userId &&
      post.decided_at !== null &&
      Math.abs(now.getTime() - post.decided_at.getTime()) <= SAME_DECISION_WINDOW_MS;
    if (justValidated && unchanged) {
      return { status: post.status, scheduledAt: post.scheduled_at, departsNow: post.scheduled_at.getTime() <= now.getTime() };
    }
    if (post.status === 'a_valider' && !unchanged) {
      throw new RefusedError('contenu_change', 'Ce post a changé depuis son affichage : relisez-le avant de décider.');
    }
    if (decision.type !== 'validate' && OVERRIDABLE.has(post.status)) return overrideValidation(trx, post, access, decision, now);
  }

  if (decision.type === 'validate' && access.relation !== 'none' && post.status === 'a_valider' && !post.has_blocking_markers) await settleVisualReview(trx, post, access, decision, now);

  // Une nouvelle demande de modification repart avec tous ses essais de reprise. Un refus laisse
  // un court délai pour être annulé avant que la reprise ne remplace le post.
  const reworkReset =
    decision.type === 'requestChanges' ? { rework_attempts: 0, rework_retry_at: null } : decision.type === 'refuse' ? { rework_attempts: 0, rework_retry_at: afterUndoWindow(now), last_error: null } : {};
  const status = await applyAndRecord(trx, post, access, decision, now, reworkReset);
  await audit(trx, access, post.workspace_id, `post.${decision.type}`, post.id, { asDelegate: access.relation === 'delegate' }, now);

  if (decision.type !== 'validate' || post.scheduled_at.getTime() > now.getTime()) {
    return { status, scheduledAt: post.scheduled_at, departsNow: false };
  }

  // RÈG-06 : validé après son créneau.
  const context = await slotContext(trx, post.workspace_id, now);
  const departure = departureForValidatedPost(
    {
      postId: post.id,
      accountId: post.account_id,
      scheduledAt: post.scheduled_at,
      ...(post.must_publish_by === null ? {} : { mustPublishBy: post.must_publish_by }),
    },
    now,
    context,
  );
  if (departure.kind === 'abandon') {
    throw new RefusedError(
      departure.reason,
      departure.reason === 'evenement_passe'
        ? 'L’événement annoncé par ce post est passé : il ne peut plus être publié.'
        : 'Aucun créneau libre n’a été trouvé pour ce post.',
    );
  }
  const at = departure.at;
  await trx
    .updateTable('posts')
    .set({ scheduled_at: at, week_start: weekStartOf(at, context.calendar) })
    .where('id', '=', post.id)
    .execute();
  return { status, scheduledAt: at, departsNow: departure.kind === 'depart_now' };
}

export interface TextEditOutcome {
  readonly revision: number;
  readonly status: PostStatus;
  readonly hasBlockingMarkers: boolean;
  /** L'image du post reprend encore l'ancien texte : à refaire ou à garder avant de valider. */
  readonly visualNeedsReview: boolean;
}

/**
 * Correction du texte (révision) ; RÈG-07 pour un post déjà validé. `contentStamp` : la version
 * que la personne corrigeait ; si le post a changé depuis, rien n'est enregistré.
 */
export async function editPostText(db: Database, userId: string, postId: string, body: string, now: Date, shown: { readonly contentStamp?: string } = {}): Promise<TextEditOutcome> {
  if (body.trim().length === 0) throw new RefusedError('empty_body', 'Le texte ne peut pas être vide.');
  if (characterCount(body) > MAX_BODY_LENGTH) throw new RefusedError('body_too_long', `Le texte dépasse ${MAX_BODY_LENGTH} caractères (limite LinkedIn).`);

  return asUser(db, userId, async (trx) => {
    const post = await loadPost(trx, postId);
    const access = await loadAccess(trx, userId, post.workspace_id, post.account_id);
    if (!canEditPost(access)) throw new ForbiddenError('editText');

    const previous = post.current_version_id === null ? undefined : await trx.selectFrom('post_versions').select(['body', 'revision']).where('id', '=', post.current_version_id).executeTakeFirst();
    const textChanged = previous?.body !== body;
    const newTextHasMarkers = hasBlockingMarkers(body);
    const visualOutdated = textChanged && (await hasRenderedVisual(trx, post.id));
    const edit = onTextEdited({ status: post.status, hasBlockingMarkers: post.has_blocking_markers }, access.actor, now, newTextHasMarkers, visualOutdated);
    if (!edit.allowed) throw new RefusedError('not_editable', 'Ce post ne peut plus être corrigé ici (déjà parti ou sorti du circuit).');
    await assertContentUnchanged(trx, post, shown.contentStamp);
    // Rien n'a changé : pas de nouvelle version, l'image reste celle du texte. Un post « à modifier »
    // repasse quand même à valider : la personne a relu et gardé ce texte.
    if (!textChanged && post.status !== 'modif' && previous !== undefined) {
      return { revision: previous.revision, status: post.status, hasBlockingMarkers: newTextHasMarkers, visualNeedsReview: await needsVisualReview(trx, post.id) };
    }
    if (post.status === 'erreur' && edit.statusChange !== null) await refuseReviewWhileUncertain(trx, post.id);

    const last = await trx.selectFrom('post_versions').select((eb) => eb.fn.max('revision').as('revision')).where('post_id', '=', post.id).executeTakeFirst();
    const revision = (last?.revision ?? 0) + 1;
    const version = await trx
      .insertInto('post_versions')
      .values({ workspace_id: post.workspace_id, post_id: post.id, revision, body, author_kind: 'user', author_user_id: userId })
      .returning('id')
      .executeTakeFirstOrThrow();

    let status = post.status;
    await trx.updateTable('posts').set({ current_version_id: version.id }).where('id', '=', post.id).execute();
    if (edit.statusChange !== null) {
      status = edit.statusChange.to;
      // En erreur ou en reprise, le post n'occupait plus son créneau : il a pu être repris.
      if (post.status === 'erreur' || post.status === 'modif') {
        const slot = await recoverSlot(trx, post, now);
        if (slot.kind !== 'free') await trx.updateTable('posts').set({ scheduled_at: slot.at, week_start: slot.weekStart }).where('id', '=', post.id).execute();
      }
      // Une reprise en attente n'a plus d'objet : la personne a corrigé le texte elle-même.
      await trx
        .updateTable('posts')
        .set({
          status,
          ...(edit.statusChange.from === 'modif' && { rework_attempts: 0, rework_retry_at: null, rework_lease_until: null }),
          // Revenu en validation, un post en erreur n'a plus de relance programmée.
          ...(edit.statusChange.from === 'erreur' && { next_publish_attempt_at: null, publish_resume_until: null }),
        })
        .where('id', '=', post.id)
        .execute();
      await trx
        .insertInto('post_status_history')
        .values({
          workspace_id: post.workspace_id,
          post_id: post.id,
          from_status: edit.statusChange.from,
          to_status: edit.statusChange.to,
          actor_kind: 'user',
          actor_user_id: userId,
          reason: edit.statusChange.reason,
          at: now,
        })
        .execute();
      if (status === 'a_valider') {
        await sql`select app.notify_back_to_validation(${post.id}::uuid, ${newTextHasMarkers ? 'marqueur' : 'modification'})`.execute(trx);
      }
    }
    await audit(trx, access, post.workspace_id, 'post.texte_corrige', post.id, { revision }, now);
    return { revision, status, hasBlockingMarkers: newTextHasMarkers, visualNeedsReview: await needsVisualReview(trx, post.id) };
  });
}

export interface RescheduleOutcome {
  readonly scheduledAt: Date;
  /** Créneau hors des plages autorisées de l'espace : l'interface le signale (RÈG-04). */
  readonly outsideAllowedHours: boolean;
}

const RESCHEDULABLE: ReadonlySet<PostStatus> = new Set<PostStatus>(['a_valider', 'valide']);

/** VAL-02 « changer la date et l'heure » (RÈG-04) ; ne compte pas comme une replanification. */
export async function reschedulePost(db: Database, userId: string, postId: string, at: Date, now: Date): Promise<RescheduleOutcome> {
  return asUser(db, userId, async (trx) => {
    const post = await loadPost(trx, postId);
    const access = await loadAccess(trx, userId, post.workspace_id, post.account_id);
    if (!canReschedulePost(access)) throw new ForbiddenError('reschedule');
    if (!RESCHEDULABLE.has(post.status)) throw new RefusedError('not_reschedulable', 'Le créneau de ce post ne peut plus être changé.');
    if (post.must_publish_by !== null && at.getTime() > post.must_publish_by.getTime()) {
      throw new RefusedError('after_event', 'Ce créneau tombe après l’événement annoncé par le post.');
    }

    const context = await slotContext(trx, post.workspace_id, now);
    const check = checkManualSlot(at, post.account_id, now, context, post.id);
    if (!check.ok) {
      const code = check.errors[0] ?? 'slot_conflict';
      throw new RefusedError(code, code === 'too_soon' ? 'Choisissez un créneau à au moins 15 minutes d’ici.' : 'Ce créneau est déjà pris ou trop proche d’un autre post.');
    }
    await trx
      .updateTable('posts')
      .set({ scheduled_at: at, week_start: weekStartOf(at, context.calendar) })
      .where('id', '=', post.id)
      .execute();
    await trx
      .insertInto('post_status_history')
      .values({
        workspace_id: post.workspace_id,
        post_id: post.id,
        from_status: post.status,
        to_status: post.status,
        actor_kind: 'user',
        actor_user_id: userId,
        reason: `Créneau changé à la main : ${post.scheduled_at.toISOString()} → ${at.toISOString()}`,
        at: now,
      })
      .execute();
    await audit(trx, access, post.workspace_id, 'post.replanifie_main', post.id, { from: post.scheduled_at, to: at }, now);
    return { scheduledAt: at, outsideAllowedHours: check.outsideAllowedHours };
  });
}

/** VAL-08 : retirer un post validé tant qu'il n'est pas parti. */
export async function withdrawPost(db: Database, userId: string, postId: string, now: Date): Promise<PostStatus> {
  return asUser(db, userId, async (trx) => {
    const post = await loadPost(trx, postId);
    const access = await loadAccess(trx, userId, post.workspace_id, post.account_id);
    const status = await applyAndRecord(trx, post, access, { type: 'withdraw', reason: 'Retiré par une personne' }, now);
    await audit(trx, access, post.workspace_id, 'post.retire', post.id, {}, now);
    return status;
  });
}

/**
 * Annule un refus fait par erreur, tant que la reprise n'a pas commencé : le post redevient à
 * valider, sur son créneau s'il est libre. Même règle que pour revenir sur une validation : le
 * titulaire, ou la personne qui a refusé.
 */
export async function undoRefusal(db: Database, userId: string, postId: string, now: Date): Promise<PostStatus> {
  return refusingSlotRace(() =>
    asUser(db, userId, async (trx) => {
      const post = await loadPost(trx, postId);
      const access = await loadAccess(trx, userId, post.workspace_id, post.account_id);
      if (post.status !== 'refuse') throw new RefusedError('refus_non_annulable', 'Ce refus ne peut plus être annulé : le post a changé d’état.');
      if (!mayOverrideValidation(access.relation, access.userId, post.decided_by)) throw new ForbiddenError('undoRefuse');
      if (await reworkHasStarted(trx, post.id, now)) throw new RefusedError('reprise_commencee', 'La rédaction d’un autre sujet a déjà commencé : ce refus ne peut plus être annulé.');
      const slot = await recoverSlot(trx, post, now);
      const status = await applyAndRecord(trx, post, access, { type: 'undoRefuse' }, now, {
        decided_by: null,
        decided_at: null,
        decided_as_delegate: null,
        decision_note: null,
        rework_attempts: 0,
        rework_retry_at: null,
        rework_lease_until: null,
        last_error: null,
        reminders_sent: [],
        ...(slot.kind !== 'free' && { scheduled_at: slot.at, week_start: slot.weekStart }),
      });
      await audit(trx, access, post.workspace_id, 'post.refus_annule', post.id, {}, now);
      return status;
    }),
  );
}

/** La reprise tient le post, ou a déjà produit son remplaçant. */
export async function reworkHasStarted(trx: Tx, postId: string, now: Date): Promise<boolean> {
  const row = await trx
    .selectFrom('posts as p')
    .select((eb) => ['p.rework_lease_until', eb.exists(eb.selectFrom('posts as s').select('s.id').whereRef('s.replaces_post_id', '=', 'p.id')).as('replaced')])
    .where('p.id', '=', postId)
    .executeTakeFirstOrThrow();
  return Boolean(row.replaced) || (row.rework_lease_until !== null && row.rework_lease_until.getTime() > now.getTime());
}

export interface RetryOutcome {
  readonly status: PostStatus;
  /** Créneau à venir, repris, ou heure non permise : nouvel essai programmé à cette date. */
  readonly postponedTo: Date | null;
  /** Pourquoi le post attend. */
  readonly cause?: SendWaitCause;
  /** Revenu à valider parce que son image reprend un ancien texte ou porte un défaut. */
  readonly outdatedVisual?: true;
}

export interface RetryOptions {
  readonly confirmedAbsent?: boolean;
  /** Ce que la personne a sous les yeux : un post changé depuis n'est pas relancé. */
  readonly contentStamp?: string;
}

/** PUB-04 : « réessayer » ; le statut seul, pour les appels qui n'ont pas besoin du détail. */
export async function retryPublication(db: Database, userId: string, postId: string, now: Date, options: RetryOptions = {}): Promise<PostStatus> {
  return (await retryPublicationOutcome(db, userId, postId, now, options)).status;
}

/**
 * PUB-04 : bouton « réessayer » après une erreur de publication. Après une issue incertaine, le
 * post est peut-être déjà en ligne : republier exige que la personne confirme son absence (PUB-03).
 * Le départ suit la règle unique (`decideSend`) : une relance ne devance jamais le créneau annoncé
 * et ne part pas hors des plages. Si le compte a été déconnecté depuis la validation, le post
 * repasse à valider.
 */
export async function retryPublicationOutcome(db: Database, userId: string, postId: string, now: Date, options: RetryOptions = {}): Promise<RetryOutcome> {
  const outcome = await tryRetry(db, userId, postId, now, options);
  if (!('revalidate' in outcome)) return outcome;
  const cause = outcome.revalidate;
  const visual = cause === 'visuel' || cause === 'visuel_demande';
  // Écrit après la transaction de la personne, qui tient le verrou du post : seul le système
  // change ce statut et écrit ces notifications. Le statut est relu sous verrou.
  const status = await asSystem(db, async (trx) => {
    const post = await trx.selectFrom('posts').select(['id', 'workspace_id', 'account_id', 'status', 'scheduled_at', 'must_publish_by']).where('id', '=', postId).forUpdate().executeTakeFirstOrThrow();
    if (post.status !== 'erreur') return post.status;
    if (cause === 'visuel_demande') return sendFailedPostBackToValidation(trx, post, DISCARDED_VISUAL, 'visuel_demande', now, { exceptUserId: userId });
    return cause === 'visuel'
      ? sendFailedPostBackToValidation(trx, post, OUTDATED_VISUAL, 'visuel_ancien', now, { exceptUserId: userId })
      : sendFailedPostBackToValidation(trx, post, DISCONNECTED_SINCE_VALIDATION, 'deconnexion', now, { exceptUserId: userId, stopReason: 'compte_deconnecte' });
  });
  return { status, postponedTo: null, ...(visual && { outdatedVisual: true as const }) };
}

type RetryStep = RetryOutcome | { readonly revalidate: 'deconnexion' | 'visuel' | 'visuel_demande' };

async function tryRetry(db: Database, userId: string, postId: string, now: Date, options: RetryOptions): Promise<RetryStep> {
  return refusingSlotRace(() => asUser(db, userId, async (trx): Promise<RetryStep> => {
    const post = await loadPost(trx, postId);
    const access = await loadAccess(trx, userId, post.workspace_id, post.account_id);
    const workspace = await trx.selectFrom('workspaces').select(['org_id', 'status']).where('id', '=', post.workspace_id).executeTakeFirstOrThrow();
    if ((await isOrgSuspended(trx, workspace.org_id)) || (await isPublicationBlockedByPayment(trx, workspace.org_id, now))) {
      throw new RefusedError('organisation_suspendue', 'Le service est suspendu : la publication est arrêtée.');
    }
    // Sans le droit de relancer, ou hors erreur, le moteur refuse : aucun créneau n'est cherché.
    if (post.status !== 'erreur' || !canRetry(post, access)) {
      const refused = await applyAndRecord(trx, post, access, { type: 'retry' }, now);
      return { status: refused, postponedTo: null };
    }
    if (workspace.status !== 'active') throw new RefusedError('espace_en_pause', 'Cet espace est en pause.');
    const account = await trx.selectFrom('social_accounts').select(['status', 'publish_mode']).where('id', '=', post.account_id).executeTakeFirstOrThrow();
    const block = accountBlock(account.status, account.publish_mode);
    if (block === 'compte_en_pause') throw new RefusedError('compte_en_pause', 'Ce compte est en pause : reprenez-le pour publier.');
    if (block !== null) throw new RefusedError('compte_a_reconnecter', 'Reconnectez ce compte LinkedIn pour publier.');
    // RÈG-11 : dit avant la vérification sur LinkedIn, qui n'aurait plus d'objet.
    if (post.must_publish_by !== null && post.must_publish_by.getTime() < now.getTime()) {
      throw new RefusedError('evenement_passe', 'L’événement annoncé par ce post est passé : il ne peut plus être publié.');
    }
    // Q1-02 : l'ordre manuel est peut-être dans la messagerie de son destinataire : lui seul décide d'un renvoi.
    const recipient = await uncertainOrderRecipient(db, post.id);
    if (recipient !== null && recipient.userId !== userId) {
      throw new RefusedError('renvoi_destinataire', `Seule la personne qui a reçu l’e-mail « À publier maintenant » (${recipient.name}) peut demander un renvoi.`);
    }
    if (options.confirmedAbsent !== true && (await lastAttemptOutcome(trx, post.id)) === 'unknown') {
      throw new RefusedError('confirmation_republication', 'Vérifiez sur LinkedIn que le post n’y est pas, puis confirmez.');
    }
    await assertContentUnchanged(trx, post, options.contentStamp);

    const { decision, weekOf } = await decideRetry(
      trx,
      { ...post, first_comment_has_markers: false, validation_stale: await isValidationStale(trx, post.id), block },
      now,
    );
    switch (decision.kind) {
      case 'blocked':
        throw new RefusedError('compte_a_reconnecter', 'Reconnectez ce compte LinkedIn pour publier.');
      case 'stop':
        if (decision.reason === 'evenement_passe') throw new RefusedError('evenement_passe', 'L’événement annoncé par ce post est passé : il ne peut plus être publié.');
        throw new RefusedError('creneau_pris', 'Le créneau de ce post a été repris et aucun autre n’est libre sur quatre semaines : retirez ou déplacez un post de ce compte, puis réessayez.');
      case 'revalidate': {
        if (decision.cause === 'marqueur') throw new RefusedError('blocking_markers', refusalMessage('blocking_markers'));
        await audit(trx, access, post.workspace_id, 'post.reessai', post.id, { revalidation: true }, now);
        return { revalidate: decision.cause };
      }
      case 'wait': {
        // Rien ne part avant ce créneau : le post reste en erreur, la reprise automatique le prendra.
        await trx.updateTable('posts').set(postponedRetry({ at: decision.at, weekStart: weekOf(decision.at), cause: decision.cause })).where('id', '=', post.id).execute();
        await trx
          .insertInto('post_status_history')
          .values({
            workspace_id: post.workspace_id,
            post_id: post.id,
            from_status: 'erreur',
            to_status: 'erreur',
            actor_kind: 'user',
            actor_user_id: userId,
            reason: RETRY_WAIT_REASONS[decision.cause],
            at: now,
          })
          .execute();
        await audit(trx, access, post.workspace_id, 'post.reessai', post.id, { confirmedAbsent: options.confirmedAbsent === true, postponedTo: decision.at }, now);
        return { status: 'erreur' as const, postponedTo: decision.at, cause: decision.cause };
      }
      case 'send': {
        const moved = decision.at.getTime() !== post.scheduled_at.getTime();
        const status = await applyAndRecord(trx, post, access, { type: 'retry' }, now, {
          publish_retries_left: 3,
          next_publish_attempt_at: now,
          publish_lease_until: null,
          publish_resume_until: null,
          // L'ancien message (« reconnectez le compte »…) ne doit pas rester à côté du nouvel essai.
          last_error: null,
          ...(moved && { scheduled_at: decision.at, week_start: weekOf(decision.at) }),
        });
        await audit(trx, access, post.workspace_id, 'post.reessai', post.id, { confirmedAbsent: options.confirmedAbsent === true }, now);
        return { status, postponedTo: null };
      }
    }
  }));
}

const RETRY_WAIT_REASONS: Record<SendWaitCause, string> = {
  creneau_a_venir: 'Relance demandée avant le créneau : le post partira à son créneau',
  hors_plage: 'Relance demandée hors des plages de publication : nouvel essai au prochain créneau libre',
  creneau_repris: 'Créneau repris par un autre post : nouvel essai au prochain créneau libre',
};

const DISCONNECTED_SINCE_VALIDATION = 'Compte LinkedIn déconnecté depuis la validation : nouvelle validation nécessaire';
const OUTDATED_VISUAL = 'L’image reprend un ancien texte ou porte un défaut : nouvelle validation nécessaire';
const DISCARDED_VISUAL = 'Un nouveau visuel a été demandé : l’image actuelle ne part pas, nouvelle validation nécessaire';

/** Même droit que la commande « retry » du moteur, sans changer le statut. */
function canRetry(post: LoadedPost, access: Access): boolean {
  return applyPostCommand({ status: post.status, hasBlockingMarkers: post.has_blocking_markers }, { type: 'retry' }, access.actor, new Date()).ok;
}

/**
 * PUB-03 : issue incertaine, la personne a vérifié que le post est en ligne. Il devient publié
 * sans nouvel envoi ; le lien, facultatif, peut être ajouté plus tard.
 */
export async function declarePublished(db: Database, userId: string, postId: string, rawUrl: string, now: Date): Promise<PostStatus> {
  const url = rawUrl.trim() === '' ? null : normalizeLinkedInPostUrl(rawUrl);
  return asUser(db, userId, async (trx) => {
    const post = await loadPost(trx, postId);
    const access = await loadAccess(trx, userId, post.workspace_id, post.account_id);
    if (post.status === 'erreur' && (await lastAttemptOutcome(trx, post.id)) !== 'unknown') {
      throw new RefusedError('pas_incertain', 'Ce post n’est pas parti : utilisez « Réessayer la publication ».');
    }
    const status = await applyAndRecord(trx, post, access, { type: 'confirmPublished' }, now, {
      published_at: now,
      published_manually: true,
      published_declared: true,
      external_post_url: url,
      next_publish_attempt_at: null,
      publish_lease_until: null,
      publish_resume_until: null,
      last_error: null,
      // Le commentaire n'est parti qu'avec un envoi confirmé : il reste à poster à la main.
      ...(post.first_comment === null ? {} : { first_comment_status: 'skipped', first_comment_error: 'À ajouter à la main sous le post.' }),
    });
    await audit(trx, access, post.workspace_id, 'post.declare_en_ligne', post.id, { withUrl: url !== null }, now);
    return status;
  });
}

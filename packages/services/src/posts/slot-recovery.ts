/**
 * Un post en erreur ou en reprise n'occupe plus son créneau (RÈG-03) : un autre post du même
 * compte a pu le prendre. Ce module lit ce qu'il faut pour appliquer la règle unique de départ
 * (`decideSend`) et, pour un post qui repasse « à valider », lui retrouve un créneau.
 */
import {
  type PublicationBlock,
  REWORK_KEEP_SLOT_MIN_HOURS,
  OVERDUE_SEARCH_DAYS,
  SLOT_OCCUPYING_STATUSES,
  type SendDecision,
  type SendWaitCause,
  type SlotContext,
  addMinutes,
  decideSend,
  firstFreeSlot,
} from '@posts-auto/core';
import { type Tx, calendarOf, slotRulesOf, weekStartOf } from '@posts-auto/db';
import { sql } from 'kysely';
import { RefusedError } from '../errors.ts';
import { hasOpenVisualRequest, needsVisualReview } from './visual-review.ts';

export interface SlotHolder {
  readonly id: string;
  readonly workspace_id: string;
  readonly account_id: string;
  readonly scheduled_at: Date;
  readonly must_publish_by: Date | null;
}

export type SlotRecovery =
  /** Le créneau est toujours libre : rien à changer. */
  | { readonly kind: 'free' }
  /** Le post prend le prochain créneau libre. */
  | { readonly kind: 'later'; readonly at: Date; readonly weekStart: string };

const NO_SLOT = 'Le créneau de ce post a été repris et aucun autre n’est libre sur quatre semaines : retirez ou déplacez un post de ce compte, puis réessayez.';

export const isSlotViolation = (error: unknown): boolean => {
  const e = error as { code?: string; constraint?: string } | null;
  return e?.code === '23505' && e.constraint === 'posts_one_per_slot_idx';
};

/** Deux envois simultanés : le perdant reçoit le même message clair, sans erreur serveur. */
export async function refusingSlotRace<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isSlotViolation(error)) throw new RefusedError('creneau_repris', 'Ce créneau vient d’être pris par un autre post : réessayez.');
    throw error;
  }
}

/** Délai laissé à la reprise automatique après le créneau retenu (comme la file de publication). */
const POSTPONED_RETRY_WINDOW_MINUTES = 26 * 60;

const POSTPONED_MESSAGES: Record<SendWaitCause, string> = {
  creneau_a_venir: 'Ce post partira à son créneau.',
  hors_plage: 'Ce n’est plus un moment permis pour publier : il partira au prochain créneau libre.',
  creneau_repris: 'Le créneau de ce post a été repris par un autre post : il partira au prochain créneau libre.',
};

/**
 * Relance reportée à un créneau : le post reste en erreur, sans occuper de créneau, et la
 * reprise automatique le fait partir à cette date.
 */
export const postponedRetry = (slot: { readonly at: Date; readonly weekStart: string; readonly cause: SendWaitCause }) => ({
  scheduled_at: slot.at,
  week_start: slot.weekStart,
  publish_retries_left: 3,
  next_publish_attempt_at: slot.at,
  publish_lease_until: null,
  publish_resume_until: addMinutes(slot.at, POSTPONED_RETRY_WINDOW_MINUTES),
  last_error: POSTPONED_MESSAGES[slot.cause],
});

export async function slotContextFor(trx: Tx, workspaceId: string, now: Date): Promise<SlotContext> {
  const ws = await trx
    .selectFrom('workspaces')
    .select(['timezone', 'allowed_hours', 'holidays_calendar', 'slot_step_minutes', 'max_posts_per_account_per_day', 'min_gap_minutes', 'max_posts_per_slot'])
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

/**
 * LNK-05 : la dernière validation date d'avant la dernière déconnexion du compte. S'écrit sur une
 * requête où `p` est le post et `a` son compte.
 */
export const validationStaleSql = sql<boolean>`(
  a.disconnected_at is not null
  and a.disconnected_at > coalesce(
    (select max(h.at) from post_status_history h where h.post_id = p.id and h.from_status = 'a_valider' and h.to_status = 'valide'),
    p.decided_at,
    '-infinity'::timestamptz
  )
)`;

/** Même contrôle pour un seul post. */
export async function isValidationStale(trx: Tx, postId: string): Promise<boolean> {
  const row = await trx
    .selectFrom('posts as p')
    .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
    .select(validationStaleSql.as('stale'))
    .where('p.id', '=', postId)
    .executeTakeFirstOrThrow();
  return row.stale;
}

export interface RetryFacts extends SlotHolder {
  readonly has_blocking_markers: boolean | null;
  readonly first_comment_has_markers: boolean;
  readonly validation_stale: boolean;
  readonly block: PublicationBlock | null;
}

/** La règle unique de départ, pour une relance d'un post en erreur (il n'occupe plus son créneau). */
export async function decideRetry(trx: Tx, post: RetryFacts, now: Date): Promise<{ readonly decision: SendDecision; readonly weekOf: (at: Date) => string }> {
  const context = await slotContextFor(trx, post.workspace_id, now);
  const decision = decideSend(
    {
      postId: post.id,
      accountId: post.account_id,
      scheduledAt: post.scheduled_at,
      mustPublishBy: post.must_publish_by,
      hasBlockingMarkers: post.has_blocking_markers !== false || post.first_comment_has_markers,
      validationStale: post.validation_stale,
      visualNeedsReview: await needsVisualReview(trx, post.id),
      visualRequestOpen: await hasOpenVisualRequest(trx, post.id),
      block: post.block,
      holdsSlot: false,
      isRetry: true,
    },
    now,
    context,
  );
  return { decision, weekOf: (at) => weekStartOf(at, context.calendar) };
}

/**
 * Créneau d'un post qui repasse « à valider » : le sien s'il est encore libre, sinon le prochain
 * créneau libre, en laissant au titulaire le temps de relire (RÈG-14).
 */
export async function recoverSlot(trx: Tx, post: SlotHolder, now: Date): Promise<SlotRecovery> {
  const taken = await trx
    .selectFrom('posts')
    .select('id')
    .where('account_id', '=', post.account_id)
    .where('scheduled_at', '=', post.scheduled_at)
    .where('id', '<>', post.id)
    .where('status', 'in', [...SLOT_OCCUPYING_STATUSES])
    .executeTakeFirst();
  if (taken === undefined) return { kind: 'free' };

  if (post.must_publish_by !== null && post.must_publish_by.getTime() < now.getTime()) {
    throw new RefusedError('evenement_passe', 'L’événement annoncé par ce post est passé : il ne peut plus être publié.');
  }
  const context = await slotContextFor(trx, post.workspace_id, now);
  const next = firstFreeSlot(post.account_id, addMinutes(now, REWORK_KEEP_SLOT_MIN_HOURS * 60), addMinutes(now, OVERDUE_SEARCH_DAYS * 24 * 60), context, post.id);
  if (next === null || (post.must_publish_by !== null && next.getTime() > post.must_publish_by.getTime())) throw new RefusedError('creneau_pris', NO_SLOT);
  return { kind: 'later', at: next, weekStart: weekStartOf(next, context.calendar) };
}

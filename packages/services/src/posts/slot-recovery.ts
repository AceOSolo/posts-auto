/**
 * Un post en erreur ou en reprise n'occupe plus son créneau (RÈG-03) : un autre post du même
 * compte a pu le prendre. Avant de le remettre dans le circuit, on vérifie ce créneau et, s'il
 * est pris, on en trouve un autre selon les règles habituelles (RÈG-06, RÈG-11).
 */
import { LATE_GRACE_MINUTES, OVERDUE_SEARCH_DAYS, REWORK_KEEP_SLOT_MIN_HOURS, SLOT_OCCUPYING_STATUSES, addMinutes, departureForValidatedPost, firstFreeSlot, type SlotContext } from '@posts-auto/core';
import { type Tx, calendarOf, slotRulesOf, weekStartOf } from '@posts-auto/db';
import { RefusedError } from '../errors.ts';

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
  /** Créneau repris : le post peut partir tout de suite. */
  | { readonly kind: 'now'; readonly at: Date; readonly weekStart: string }
  /** Le post prend le prochain créneau libre : le sien est repris, ou l'heure n'est plus permise. */
  | { readonly kind: 'later'; readonly at: Date; readonly weekStart: string; readonly outsideHours?: true };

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

/**
 * Relance reportée au prochain créneau libre : le post reste en erreur, sans occuper de
 * créneau, et la reprise automatique le fait partir à cette date.
 */
export const postponedRetry = (slot: { readonly at: Date; readonly weekStart: string; readonly outsideHours?: true }) => ({
  scheduled_at: slot.at,
  week_start: slot.weekStart,
  publish_retries_left: 3,
  next_publish_attempt_at: slot.at,
  publish_lease_until: null,
  publish_resume_until: addMinutes(slot.at, POSTPONED_RETRY_WINDOW_MINUTES),
  last_error: slot.outsideHours
    ? 'Ce n’est plus un moment permis pour publier : il partira au prochain créneau libre.'
    : 'Le créneau de ce post a été repris par un autre post : il partira au prochain créneau libre.',
});

async function contextFor(trx: Tx, workspaceId: string, now: Date): Promise<SlotContext> {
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
 * `mayLeaveNow` : une relance de publication peut partir tout de suite ; un post qui repasse
 * « à valider » attend au contraire le prochain créneau, le temps d'être relu.
 */
export async function recoverSlot(trx: Tx, post: SlotHolder, now: Date, options: { readonly mayLeaveNow: boolean }): Promise<SlotRecovery> {
  const taken = await trx
    .selectFrom('posts')
    .select('id')
    .where('account_id', '=', post.account_id)
    .where('scheduled_at', '=', post.scheduled_at)
    .where('id', '<>', post.id)
    .where('status', 'in', [...SLOT_OCCUPYING_STATUSES])
    .executeTakeFirst();
  const late = now.getTime() - post.scheduled_at.getTime() > LATE_GRACE_MINUTES * 60_000;
  if (taken === undefined && !(options.mayLeaveNow && late)) return { kind: 'free' };

  const context = await contextFor(trx, post.workspace_id, now);
  const weekOf = (at: Date) => weekStartOf(at, context.calendar);
  if (taken === undefined) {
    // RÈG-06 : créneau libre mais dépassé, une relance ne part pas hors des plages autorisées.
    const departure = departureForValidatedPost(
      { postId: post.id, accountId: post.account_id, scheduledAt: post.scheduled_at, ...(post.must_publish_by === null ? {} : { mustPublishBy: post.must_publish_by }) },
      now,
      context,
    );
    if (departure.kind === 'move') return { kind: 'later', at: departure.at, weekStart: weekOf(departure.at), outsideHours: true };
    if (departure.kind === 'abandon') {
      if (departure.reason === 'evenement_passe') throw new RefusedError('evenement_passe', 'L’événement annoncé par ce post est passé : il ne peut plus être publié.');
      throw new RefusedError('plus_de_creneau', 'Aucun créneau libre n’a été trouvé pour ce post.');
    }
    return { kind: 'free' };
  }
  if (post.must_publish_by !== null && post.must_publish_by.getTime() < now.getTime()) {
    throw new RefusedError('evenement_passe', 'L’événement annoncé par ce post est passé : il ne peut plus être publié.');
  }
  if (options.mayLeaveNow) {
    // Le créneau d'origine ne compte plus : seul l'instant présent et la suite sont possibles.
    const departure = departureForValidatedPost(
      {
        postId: post.id,
        accountId: post.account_id,
        scheduledAt: new Date(Math.min(post.scheduled_at.getTime(), now.getTime())),
        ...(post.must_publish_by === null ? {} : { mustPublishBy: post.must_publish_by }),
      },
      now,
      context,
    );
    if (departure.kind === 'depart_now') return { kind: 'now', at: departure.at, weekStart: weekOf(departure.at) };
    if (departure.kind === 'move') return { kind: 'later', at: departure.at, weekStart: weekOf(departure.at) };
    if (departure.kind === 'abandon' && departure.reason === 'evenement_passe') {
      throw new RefusedError('evenement_passe', 'L’événement annoncé par ce post est passé : il ne peut plus être publié.');
    }
    throw new RefusedError('creneau_pris', NO_SLOT);
  }
  // Comme une reprise (RÈG-14) : le titulaire a le temps de relire avant le départ.
  const next = firstFreeSlot(post.account_id, addMinutes(now, REWORK_KEEP_SLOT_MIN_HOURS * 60), addMinutes(now, OVERDUE_SEARCH_DAYS * 24 * 60), context, post.id);
  if (next === null || (post.must_publish_by !== null && next.getTime() > post.must_publish_by.getTime())) throw new RefusedError('creneau_pris', NO_SLOT);
  return { kind: 'later', at: next, weekStart: weekOf(next) };
}

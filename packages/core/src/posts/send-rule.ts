/**
 * La règle unique de départ : un post peut-il entrer en envoi maintenant ?
 *
 * Toute voie vers l'état « en cours d'envoi » passe par `decideSend` :
 * - le départ au créneau (`startPublishing`, file de publication) ;
 * - « Réessayer la publication » (`retry`, titulaire ou équipe) ;
 * - la relance du support (`retry`, back-office) ;
 * - la reprise automatique après une panne (`autoRetry`) ;
 * - la tentative elle-même, juste avant l'appel à LinkedIn ou l'envoi de l'e-mail de publication ;
 * - la remise en file après une reconnexion (`requeue`), qui décide du créneau.
 *
 * Elle dit ce qui l'empêche, dans l'ordre : un marqueur (VAL-03), une validation antérieure à une
 * déconnexion (LNK-05), une image écartée par une demande de nouveau visuel non réglée, une image
 * restée sur un ancien texte ou signalée défectueuse sans que personne l'ait gardée, un blocage du
 * compte ou du service (RÈG-22, FAC-06), l'événement passé (RÈG-11), le créneau à venir, puis les
 * plages autorisées et les créneaux occupés (RÈG-03, RÈG-06).
 */
import { type SlotContext, LATE_GRACE_MINUTES, OVERDUE_SEARCH_DAYS, departureForValidatedPost, firstFreeSlot } from '../scheduling/slots.ts';
import { addMinutes, isWithinAllowedHours } from '../calendar/workspace-calendar.ts';
import type { PublicationBlock } from './departure.ts';

export interface SendCandidate {
  readonly postId: string;
  readonly accountId: string;
  readonly scheduledAt: Date;
  readonly mustPublishBy?: Date | null;
  /** Le texte ou le premier commentaire contient un marqueur. */
  readonly hasBlockingMarkers: boolean;
  /** Le compte a été déconnecté depuis la dernière validation (LNK-05). */
  readonly validationStale: boolean;
  /** Le visuel reprend un texte antérieur ou porte un défaut, et personne ne l'a gardé. */
  readonly visualNeedsReview: boolean;
  /**
   * Un nouveau visuel a été demandé et n'est pas réglé (en préparation ou en échec) : l'image
   * actuelle est écartée tant qu'une personne qui décide n'a pas validé la nouvelle ou gardé celle-ci.
   */
  readonly visualRequestOpen: boolean;
  /** Ce qui retient le post (compte, espace, abonnement). */
  readonly block: PublicationBlock | null;
  /** Validé ou en envoi : il occupe son créneau. En erreur, un autre post a pu le prendre. */
  readonly holdsSlot: boolean;
  /**
   * Nouvel essai après un échec. Un premier départ garde la tolérance d'horloge de la file
   * (un créneau à 18 h 00 pris à 18 h 00 min 30 s reste à l'heure) ; pas une relance.
   */
  readonly isRetry: boolean;
}

export type SendWaitCause =
  /** Le créneau du post n'est pas encore arrivé. */
  | 'creneau_a_venir'
  /** Ce n'est pas un moment permis pour publier. */
  | 'hors_plage'
  /** Un autre post a pris son créneau. */
  | 'creneau_repris';

export type SendDecision =
  /** Il peut partir maintenant ; `at` est le créneau à retenir. */
  | { readonly kind: 'send'; readonly at: Date }
  /** Il ne part pas maintenant : il attend ce créneau. */
  | { readonly kind: 'wait'; readonly at: Date; readonly cause: SendWaitCause }
  /** Il doit de nouveau être validé. */
  | { readonly kind: 'revalidate'; readonly cause: 'marqueur' | 'deconnexion' | 'visuel_demande' | 'visuel' }
  /** Il ne peut plus partir. */
  | { readonly kind: 'stop'; readonly reason: 'evenement_passe' | 'plus_de_creneau' }
  /** Il attend qu'un blocage soit levé. */
  | { readonly kind: 'blocked'; readonly block: PublicationBlock };

/** Un autre post du compte occupe-t-il exactement ce créneau ? */
function slotTaken(post: SendCandidate, context: SlotContext): boolean {
  if (post.holdsSlot) return false;
  const at = post.scheduledAt.getTime();
  return context.occupied.some((slot) => slot.postId !== post.postId && slot.accountId === post.accountId && slot.at.getTime() === at);
}

export function decideSend(post: SendCandidate, now: Date, context: SlotContext): SendDecision {
  if (post.hasBlockingMarkers) return { kind: 'revalidate', cause: 'marqueur' };
  if (post.validationStale) return { kind: 'revalidate', cause: 'deconnexion' };
  if (post.visualRequestOpen) return { kind: 'revalidate', cause: 'visuel_demande' };
  if (post.visualNeedsReview) return { kind: 'revalidate', cause: 'visuel' };
  if (post.block !== null) return { kind: 'blocked', block: post.block };
  const deadline = post.mustPublishBy ?? null;
  if (deadline !== null && deadline.getTime() < now.getTime()) return { kind: 'stop', reason: 'evenement_passe' };

  const taken = slotTaken(post, context);
  const elapsed = now.getTime() - post.scheduledAt.getTime();

  // Créneau à venir : personne ne le devance, ni une relance ni un second clic.
  if (elapsed < 0) {
    if (!taken) return { kind: 'wait', at: post.scheduledAt, cause: 'creneau_a_venir' };
    const next = firstFreeSlot(post.accountId, now, addMinutes(now, OVERDUE_SEARCH_DAYS * 24 * 60), context, post.postId);
    if (next === null) return { kind: 'stop', reason: 'plus_de_creneau' };
    if (deadline !== null && next.getTime() > deadline.getTime()) return { kind: 'stop', reason: 'evenement_passe' };
    return { kind: 'wait', at: next, cause: 'creneau_repris' };
  }

  // À l'heure. Une relance doit aussi tomber dans une plage permise, sauf si le créneau a été
  // choisi à la main hors des plages (RÈG-04).
  if (!taken && elapsed <= LATE_GRACE_MINUTES * 60_000) {
    const allowedNow = isWithinAllowedHours(now, context.calendar);
    const slotOutsideHours = !isWithinAllowedHours(post.scheduledAt, context.calendar);
    if (allowedNow || !post.isRetry || slotOutsideHours) return { kind: 'send', at: post.scheduledAt };
  }

  // En retard, ou créneau repris (RÈG-06).
  const departure = departureForValidatedPost(
    { postId: post.postId, accountId: post.accountId, scheduledAt: post.scheduledAt, ...(deadline === null ? {} : { mustPublishBy: deadline }) },
    now,
    context,
  );
  switch (departure.kind) {
    case 'depart_now':
    case 'keep':
      return { kind: 'send', at: departure.at };
    case 'move':
      return { kind: 'wait', at: departure.at, cause: taken ? 'creneau_repris' : 'hors_plage' };
    case 'abandon':
      return { kind: 'stop', reason: departure.reason };
  }
}

/**
 * VAL-04 : à chaque écran, une phrase claire sur le départ du post.
 * Exemples du cahier : « Part demain à 12h », « Partira en retard à 16h »,
 * « Replanifié : créneau de mardi manqué ».
 */
import { DateTime } from 'luxon';
import type { PostStatus } from './status.ts';

/** Ce qui retient un post : tant que ce blocage dure, aucune heure de départ n'est vraie. */
export type PublicationBlock = 'paiement' | 'service_suspendu' | 'espace_en_pause' | 'compte_en_pause' | 'compte_a_reconnecter';

const BLOCK_SENTENCES: Record<PublicationBlock, string> = {
  paiement: 'En attente : publication suspendue jusqu’au règlement',
  service_suspendu: 'En attente : service suspendu',
  espace_en_pause: 'En attente : espace en pause',
  compte_en_pause: 'En attente : compte en pause',
  compte_a_reconnecter: 'En attente : reconnectez le compte pour qu’il parte',
};

/** Avec une connexion LinkedIn : seuls ces états permettent d'envoyer un post. */
export const API_PUBLISHABLE_ACCOUNT_STATUSES = ['connected', 'expiring'] as const;
/** Sans connexion LinkedIn (e-mail, scénario du client) : ces états arrêtent quand même l'envoi. */
export const ALWAYS_BLOCKING_ACCOUNT_STATUSES = ['paused', 'revoked'] as const;

/** Le compte peut-il publier ? Même règle pour la file, les relances et les écrans. */
export function accountBlock(status: string, publishMode: string): PublicationBlock | null {
  if (status === 'paused') return 'compte_en_pause';
  if (status === 'revoked') return 'compte_a_reconnecter';
  if (publishMode !== 'auto') return null;
  return (API_PUBLISHABLE_ACCOUNT_STATUSES as readonly string[]).includes(status) ? null : 'compte_a_reconnecter';
}

export interface DepartureInput {
  readonly status: PostStatus;
  readonly scheduledAt: Date;
  readonly originalScheduledAt?: Date | null;
  readonly rescheduleCount?: number;
  readonly publishedAt?: Date | null;
  /** Ce qui empêche le départ (compte, espace, abonnement), s'il y a lieu. */
  readonly block?: PublicationBlock | null;
  /** Erreur en cours de reprise : date du prochain essai automatique. */
  readonly nextAttemptAt?: Date | null;
  /** PUB-09 : le post part par e-mail au titulaire. */
  readonly manual?: boolean;
}

/** « 12h », « 12h30 ». */
function hour(local: DateTime): string {
  return local.minute === 0 ? `${local.hour}h` : `${local.hour}h${String(local.minute).padStart(2, '0')}`;
}

/** « aujourd'hui », « demain », « jeudi », « lundi 30 novembre ». */
function day(local: DateTime, now: DateTime): string {
  const days = Math.round(local.startOf('day').diff(now.startOf('day'), 'days').days);
  if (days === 0) return 'aujourd’hui';
  if (days === 1) return 'demain';
  if (days === -1) return 'hier';
  const weekday = local.setLocale('fr').toFormat('cccc');
  if (days > 1 && days < 7) return weekday;
  return `${weekday} ${local.day} ${local.setLocale('fr').toFormat('LLLL')}`;
}

function when(at: Date, now: DateTime, timeZone: string): string {
  const local = DateTime.fromJSDate(at, { zone: timeZone });
  return `${day(local, now)} à ${hour(local)}`;
}

export function departureSentence(post: DepartureInput, nowInstant: Date, timeZone: string): string {
  const now = DateTime.fromJSDate(nowInstant, { zone: timeZone });
  let missed = '';
  if ((post.rescheduleCount ?? 0) > 0 && post.originalScheduledAt != null) {
    const original = DateTime.fromJSDate(post.originalScheduledAt, { zone: timeZone });
    missed = `Replanifié : créneau de ${original.setLocale('fr').toFormat('cccc')} ${hour(original)} manqué. `;
  }
  const blocked = post.block ? BLOCK_SENTENCES[post.block] : null;

  switch (post.status) {
    case 'publie':
      return post.publishedAt ? `Publié ${when(post.publishedAt, now, timeZone)}` : 'Publié';
    case 'en_publication':
      if (blocked !== null) return blocked;
      return post.manual === true ? 'Envoi par e-mail en cours' : 'Envoi à LinkedIn en cours';
    case 'erreur':
      // Seule une erreur en cours de reprise repartira d'elle-même une fois le blocage levé.
      if (post.nextAttemptAt == null) return 'Erreur de publication : voir le détail';
      return blocked ?? `Pas encore parti : nouvel essai automatique ${when(post.nextAttemptAt, now, timeZone)}`;
    case 'modif':
      return 'Modification demandée : nouvelle version en préparation';
    case 'refuse':
      return 'Refusé : un autre sujet va être proposé';
    case 'remplace':
      return 'Remplacé par une nouvelle version';
    case 'abandonne':
      return 'Sorti du circuit';
    case 'brouillon':
      return 'En préparation';
    case 'valide':
      if (blocked !== null) return blocked;
      if (post.scheduledAt.getTime() <= nowInstant.getTime()) return `${missed}Part dans quelques minutes`;
      return `${missed}Part ${when(post.scheduledAt, now, timeZone)}`;
    case 'a_valider':
      if (blocked !== null) return blocked;
      if (post.scheduledAt.getTime() <= nowInstant.getTime()) {
        return `Créneau ${when(post.scheduledAt, now, timeZone)} passé : partira dès validation, sinon sera replanifié`;
      }
      return `${missed}Partira ${when(post.scheduledAt, now, timeZone)} si validé`;
  }
}

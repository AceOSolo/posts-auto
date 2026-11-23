/**
 * Ce que le titulaire lit quand une reprise par l'IA n'a pas abouti (GEN-07). `last_error` garde
 * le détail technique pour le support ; l'écran n'en montre jamais le texte.
 */

/** L'IA aurait retiré un marqueur : sa version n'est pas gardée (VAL-03). */
export const REWORK_MARKER_LOST = 'L’IA ne peut pas appliquer cette modification sans effacer un passage à compléter. Complétez-le vous-même : le post repassera à valider.';
/** Service d'IA suspendu : la reprise attend sa levée, sans consommer d'essai. */
export const REWORK_DELAYED = 'La modification est retardée : elle repartira seule dès que le service sera rétabli.';
const REWORK_RETRYING = 'L’IA est momentanément indisponible : la modification sera reprise automatiquement.';
const REWORK_FAILED = 'L’IA n’a pas pu appliquer la modification demandée. Corrigez le texte vous-même : le post repassera à valider.';

export function reworkNotice(post: { readonly lastError: string | null; readonly attempts: number; readonly retryAt: Date | null }): string | null {
  if (post.lastError === null) return null;
  if (post.lastError === REWORK_MARKER_LOST || post.lastError === REWORK_DELAYED) return post.lastError;
  if (post.retryAt !== null) return REWORK_RETRYING;
  // Sans essai consommé, le message vient d'une étape antérieure du post : il ne concerne plus la reprise.
  return post.attempts > 0 ? REWORK_FAILED : null;
}

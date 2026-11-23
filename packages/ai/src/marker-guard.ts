/**
 * VAL-03 : un marqueur [À COMPLÉTER] ou [À VÉRIFIER] ne disparaît que par une action humaine.
 * Contrôle commun à tout ce qui fait réécrire un texte existant par l'IA (retouches, reprises,
 * second essai après relecture). La comparaison ne dépend ni de la casse, ni des espaces, ni de
 * la forme Unicode du texte (accent précomposé ou caractère combinant).
 */
import { findBlockingMarkers, visibleText } from '@posts-auto/core';

const markerKey = (marker: string) => visibleText(marker).replace(/\s+/g, ' ').replace(/\s*:\s*/, ' : ').trim().toLowerCase();
const markersOf = (text: string) => findBlockingMarkers(text).map((m) => m.text);

/** Marqueurs du texte d'origine absents du nouveau texte (chaque occurrence compte). */
export function lostMarkers(before: string, after: string): string[] {
  const kept = markersOf(after).map(markerKey);
  return markersOf(before).filter((marker) => {
    const index = kept.indexOf(markerKey(marker));
    if (index === -1) return true;
    kept.splice(index, 1);
    return false;
  });
}

/** Le modèle a retiré un marqueur malgré le second essai : sa version n'est pas enregistrée. */
export class MarkerLossError extends Error {
  readonly markers: readonly string[];

  constructor(markers: readonly string[]) {
    super(`Marqueurs retirés par la réécriture : ${markers.join(', ')}`);
    this.name = 'MarkerLossError';
    this.markers = markers;
  }
}

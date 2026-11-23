/**
 * Données de test partagées entre paquets (import : `@posts-auto/core/testing`).
 * Rien ici n'est utilisé par le code de production.
 */

/**
 * Textes et résultat attendu pour la détection des marqueurs bloquants (VAL-03).
 * Servent à vérifier que hasBlockingMarkers() et la colonne calculée
 * post_versions.has_blocking_markers donnent le même résultat.
 */
export const BLOCKING_MARKER_SAMPLES: ReadonlyArray<readonly [text: string, blocking: boolean]> = [
  ['Notre webinaire du [À COMPLÉTER : date] sur le DUERP.', true],
  ['Selon l’INRS, [À VÉRIFIER] 30 % des accidents…', true],
  ['[à compléter]', true],
  ['[A COMPLETER : nom du client]', true],
  ['[a verifier]', true],
  ['[ À  COMPLÉTER ]', true],
  ['[À Vérifier : chiffre 2025]', true],
  // Espaces Unicode : collés depuis un traitement de texte, ils ne doivent pas masquer le marqueur.
  ['[À COMPLÉTER : date]', true],
  ['[ À VÉRIFIER]', true],
  ['[À compléter]', true],
  ['[À　vérifier]', true],
  // Forme décomposée (A + accent combinant), fréquente après un copier-coller depuis un PDF.
  ['[À COMPLÉTER : date]', true],
  ['[à vérifier]', true],
  ['Le [À VÉRIFIER] chiffre.', true],
  ['[Àcompléter] (sans espace)', false],
  ['[Á compléter] (autre accent)', false],
  ['Texte prêt à publier, sans marqueur.', false],
  ['À compléter plus tard (sans crochet)', false],
  ['[Àcompléter] (sans espace)', false],
  // Caractères invisibles collés dans le marqueur (W1-03) : il se lit pareil, il bloque pareil.
  ['[À​ COMPLÉTER : date]', true],
  ['[‍À COMPLÉTER]', true],
  ['[À ⁠COMPLÉTER]', true],
  ['[‎À VÉRIFIER]', true],
  ['[À COM­PLÉTER : date]', true],
  ['[À VÉ‌RIFIER]', true],
  ['[A​̀ COMPLÉTER]', true],
  ['[À͏ COMPLÉTER]', true],
  ['[À️ VÉRIFIER]', true],
  ['﻿[À COMPLÉTER]', true],
  ['[À\u{E0020} VÉRIFIER]', true],
  // Formes de compatibilité : crochet pleine largeur, ligature.
  ['［À COMPLÉTER : date］', true],
  ['[À vériﬁer]', true],
  ['Texte​ sans marqueur, avec­un caractère invisible.', false],
  ['[Voir​ le lien]', false],
  ['[Voir le lien]', false],
  ['', false],
];

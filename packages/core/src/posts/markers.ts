/**
 * Marqueurs bloquants (GEN-04, VAL-03) : « [À COMPLÉTER : …] » et « [À VÉRIFIER] ».
 * Tant qu'il en reste un, le post ne peut pas être validé.
 *
 * Même détection que la colonne calculée `post_versions.has_blocking_markers`
 * (migration 048) ; un test de @posts-auto/db vérifie que les deux concordent.
 * Les variantes accentuées sont écrites en clair : la casse des lettres accentuées
 * n'est pas fiable partout (locale du serveur PostgreSQL, notamment).
 *
 * La détection se fait sur la forme composée (NFC) : « À » écrit « A » + accent combinant,
 * fréquent après un copier-coller, reste un marqueur. Le texte du client n'est jamais
 * réécrit : les positions rendues sont celles du texte d'origine.
 */

const MARKER_START = String.raw`\[\s*[ÀàAa]\s+(?:compl[ÉéEe]ter|v[ÉéEe]rifier)`;

const DETECT = new RegExp(MARKER_START, 'i');
/** Le marqueur entier, jusqu'au crochet fermant s'il existe (pour le surligner). */
const FIND_ALL = new RegExp(String.raw`${MARKER_START}[^\]\n]*\]?`, 'gi');
/** Une lettre et ses signes combinants : l'unité que la composition NFC peut fusionner. */
const CLUSTER = /\P{M}\p{M}*|\p{M}+/gu;

export function hasBlockingMarkers(text: string): boolean {
  return DETECT.test(text.normalize('NFC'));
}

/** Texte composé, et pour chaque position de ce texte la position dans le texte d'origine. */
function composedWithOffsets(text: string): { readonly composed: string; readonly offsets: readonly number[] | null } {
  if (text.normalize('NFC') === text) return { composed: text, offsets: null };
  const offsets: number[] = [];
  let composed = '';
  let raw = 0;
  for (const [cluster] of text.matchAll(CLUSTER)) {
    const piece = cluster.normalize('NFC');
    // Une position à l'intérieur d'une lettre composée renvoie à la fin de cette lettre.
    for (let i = 0; i < piece.length; i += 1) offsets.push(i === 0 ? raw : raw + cluster.length);
    composed += piece;
    raw += cluster.length;
  }
  offsets.push(raw);
  return { composed, offsets };
}

export interface MarkerSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Positions des marqueurs dans le texte d'origine, pour les surligner dans l'éditeur (VAL-03). */
export function findBlockingMarkers(text: string): MarkerSpan[] {
  const { composed, offsets } = composedWithOffsets(text);
  return [...composed.matchAll(FIND_ALL)].map((match) => {
    const start = offsets === null ? match.index : (offsets[match.index] as number);
    const end = offsets === null ? match.index + match[0].length : (offsets[match.index + match[0].length] as number);
    return { start, end, text: text.slice(start, end) };
  });
}

/** « [À COMPLÉTER : date] » : l'information demandée se lit après les deux-points. */
const TO_COMPLETE = /^\[\s*[ÀàAa]\s+compl[ÉéEe]ter\s*:\s*([^\]]*?)\s*\]?$/i;

export interface MarkerQuestion extends MarkerSpan {
  /** L'information à fournir, par exemple « date ». */
  readonly label: string;
}

/**
 * Les informations à demander pour compléter le texte sans l'ouvrir. Vide si un seul marqueur
 * ne se résume pas à une question (« [À VÉRIFIER] ») : il faut alors relire le passage.
 */
export function markerQuestions(text: string): MarkerQuestion[] {
  const questions: MarkerQuestion[] = [];
  for (const marker of findBlockingMarkers(text)) {
    const label = TO_COMPLETE.exec(marker.text.normalize('NFC'))?.[1];
    if (label === undefined || label === '') return [];
    questions.push({ ...marker, label });
  }
  return questions;
}

/** Remplace chaque marqueur par la réponse de même rang ; sans réponse, le marqueur reste. */
export function fillMarkers(text: string, answers: readonly string[]): string {
  return findBlockingMarkers(text).reduceRight((filled, marker, index) => {
    const answer = answers[index]?.trim() ?? '';
    return answer === '' ? filled : filled.slice(0, marker.start) + answer + filled.slice(marker.end);
  }, text);
}

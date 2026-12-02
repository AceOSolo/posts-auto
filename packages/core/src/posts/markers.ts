/**
 * Marqueurs bloquants (GEN-04, VAL-03) : « [À COMPLÉTER : …] » et « [À VÉRIFIER] ».
 * Tant qu'il en reste un, le post ne peut pas être validé.
 *
 * Même détection que la colonne calculée `post_versions.has_blocking_markers`
 * (migration 048) ; un test de @posts-auto/db vérifie que les deux concordent.
 * Les variantes accentuées sont écrites en clair : la casse des lettres accentuées
 * n'est pas fiable partout (locale du serveur PostgreSQL, notamment).
 *
 * La détection se fait sur le texte tel qu'il se lit : sans caractères invisibles (formats
 * Unicode et caractères ignorables : espace sans chasse, trait d'union conditionnel…) et en
 * forme de compatibilité composée (NFKC : accent combinant, crochets pleine largeur, ligatures).
 * Le texte du client n'est jamais réécrit : les positions rendues sont celles de l'original.
 *
 * Cette définition est la seule du code. Son pendant en base est `app.has_blocking_markers`
 * (migration 051) ; un test compare les deux sur le même jeu de cas et sur tous les caractères
 * invisibles d'Unicode.
 */

/** Les caractères qui ne se voient pas : formats (Cf) et ignorables par défaut. */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const ALL_INVISIBLE = new RegExp(INVISIBLE.source, 'gu');

const MARKER_START = String.raw`\[\s*[ÀàAa]\s+(?:compl[ÉéEe]ter|v[ÉéEe]rifier)`;

const DETECT = new RegExp(MARKER_START, 'i');
/** Le marqueur entier, jusqu'au crochet fermant s'il existe (pour le surligner). */
const FIND_ALL = new RegExp(String.raw`${MARKER_START}[^\]\n]*\]?`, 'gi');
/** Une lettre et ses signes combinants : l'unité que la normalisation peut fusionner. */
const CLUSTER = /\P{M}\p{M}*|\p{M}+/gu;

/** Le texte tel qu'il se lit : la forme sur laquelle les marqueurs sont cherchés. */
export function visibleText(text: string): string {
  return text.replace(ALL_INVISIBLE, '').normalize('NFKC');
}

export function hasBlockingMarkers(text: string): boolean {
  return DETECT.test(visibleText(text));
}

/** Texte lisible et, pour chacune de ses positions, l'étendue correspondante dans l'original. */
function visibleWithOffsets(text: string): { readonly visible: string; readonly starts: readonly number[] | null; readonly ends: readonly number[] | null } {
  if (visibleText(text) === text) return { visible: text, starts: null, ends: null };
  let kept = '';
  const origin: number[] = [];
  for (let raw = 0; raw < text.length; ) {
    const char = String.fromCodePoint(text.codePointAt(raw) as number);
    if (!INVISIBLE.test(char)) {
      kept += char;
      for (let unit = 0; unit < char.length; unit += 1) origin.push(raw + unit);
    }
    raw += char.length;
  }
  const starts: number[] = [];
  const ends: number[] = [];
  let visible = '';
  let position = 0;
  for (const [cluster] of kept.matchAll(CLUSTER)) {
    const piece = cluster.normalize('NFKC');
    const start = origin[position] as number;
    const end = (origin[position + cluster.length - 1] as number) + 1;
    for (let i = 0; i < piece.length; i += 1) {
      starts.push(start);
      ends.push(end);
    }
    visible += piece;
    position += cluster.length;
  }
  return { visible, starts, ends };
}

export interface MarkerSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Positions des marqueurs dans le texte d'origine, pour les surligner dans l'éditeur (VAL-03). */
export function findBlockingMarkers(text: string): MarkerSpan[] {
  const { visible, starts, ends } = visibleWithOffsets(text);
  return [...visible.matchAll(FIND_ALL)].map((match) => {
    const last = match.index + match[0].length - 1;
    const start = starts === null ? match.index : (starts[match.index] as number);
    const end = ends === null ? last + 1 : (ends[last] as number);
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
    const label = TO_COMPLETE.exec(visibleText(marker.text))?.[1];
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

/**
 * Tics d'écriture qui font penser à un texte écrit par une machine (chantier M2,
 * docs/cadrage/02-ce-qui-manque.md).
 *
 * Depuis juillet 2026, LinkedIn laisse ses membres signaler un post « Seems like AI slop »,
 * ce qui lui fait perdre de la portée. Ces contrôles, sans IA, repèrent les tournures les plus
 * reconnaissables ; un post qui en contient est réécrit une fois avant d'être proposé au
 * titulaire. Ils ne bloquent jamais la publication : c'est une question de style, pas de vérité.
 *
 * La liste est volontairement prudente : un tic n'est retenu que s'il est rare sous la plume
 * d'une personne. Les seuils (tirets, questions courtes, lignes à emoji) visent la répétition,
 * pas l'usage isolé.
 *
 * M18 : les tics anglais sont cherchés dans tous les posts, quelle que soit la langue du compte.
 * Une formule anglaise toute faite dans un post français est d'ailleurs un tic aussi.
 */
import { normalizeForComparison } from './rules.ts';

export type AiTellCode = 'stock_phrase' | 'not_x_but_y' | 'em_dashes' | 'emoji_list' | 'rhetorical_questions' | 'hollow_closing';

export interface AiTell {
  readonly code: AiTellCode;
  /** Consigne pour le rédacteur IA (réécriture). */
  readonly message: string;
  /** Pour une personne : ce qui est repéré, puis le conseil (testeur du site, M16). */
  readonly label: string;
  readonly tip: string;
  /** Extrait concerné, tel qu'il apparaît (ou la formule repérée). */
  readonly excerpt: string;
}

/** Formules toutes faites, repérées sans tenir compte des accents, de la casse ni de la ponctuation. */
export const AI_STOCK_PHRASES: readonly string[] = [
  'dans un monde où',
  'en constante évolution',
  'en perpétuelle évolution',
  'à l’ère du',
  'à l’ère de la',
  'aujourd’hui plus que jamais',
  'force est de constater',
  'il est crucial de',
  'véritable levier',
  'un véritable atout',
  'game changer',
  'plus qu’un simple',
  'bien plus qu’un',
  'n’hésitez pas à',
  'plongeons dans',
  'plongeons ensemble',
  'décortiquons',
  'sans plus attendre',
  'en conclusion',
  'en somme',
  'spoiler alert',
  'la réponse est simple',
  'et si je vous disais',
  'vous êtes-vous déjà demandé',
  'imaginez un instant',
];

/** M18 : les mêmes formules en anglais, retenues avec la même prudence. */
export const AI_STOCK_PHRASES_EN: readonly string[] = [
  'in today’s fast-paced world',
  'in today’s digital age',
  'in an ever-evolving',
  'ever-evolving landscape',
  'ever-changing landscape',
  'let’s dive in',
  'let’s dive into',
  'delve into',
  'unlock the power of',
  'unleash the power of',
  'harness the power of',
  'navigate the complexities',
  'it’s important to note',
  'it’s worth noting',
  'a testament to',
  'rich tapestry',
  'in the realm of',
  'embark on a journey',
  'without further ado',
  'buckle up',
  'here’s the kicker',
  'more than just a',
  'have you ever wondered',
  'imagine a world where',
  'the answer is simple',
  'feel free to reach out',
];

/** Dernière ligne réduite à une relance générique, sans lien avec le sujet. */
const HOLLOW_CLOSINGS_EXACT = new Set(
  [
    'et vous',
    'et vous qu en pensez vous',
    'qu en pensez vous',
    'et vous qu en dites vous',
    'qu en dites vous',
    'dites moi tout',
    'thoughts',
    'what do you think',
    'what are your thoughts',
    'what about you',
    'and you',
    'agree',
    'agree or disagree',
  ].map(normalizeForComparison),
);
const HOLLOW_CLOSINGS_START = [
  'partagez votre avis',
  'partagez votre experience en commentaire',
  'dites moi en commentaire',
  'dites le moi en commentaire',
  'j ai hate de lire vos',
  'let me know in the comments',
  'share your thoughts',
  'drop your thoughts',
  'drop a comment',
  'i d love to hear your thoughts',
  'comment below',
];

/**
 * « Ce n'est pas X. C'est Y. » / « Il ne s'agit pas de X, mais de Y. » Un simple « ce n'est pas
 * facile mais… » n'est pas visé : il faut la reprise par « c'est » après une ponctuation, ou la
 * construction complète « il ne s'agit pas de… mais de… ».
 */
const NOT_X_BUT_Y = [
  /\bce n['’]est (?:pas|plus)\b[^.!?\n]{1,80}?[,.;:—–]\s*c['’]est\b[^.!?\n]{0,60}/iu,
  /\bil ne s['’]agit (?:pas|plus) (?:seulement |uniquement |juste )?d(?:e |['’])[^.!?\n]{1,80}?,?\s+mais d(?:e |['’])[^.!?\n]{0,60}/iu,
  // M18 : « It's not a tool. It's a method. », « This isn't about X, it's about Y. »
  /\b(?:it|this|that)(?:['’]s| is| was) not\b[^.!?\n]{1,80}?[,.;:—–]\s*(?:it|this|that)(?:['’]s| is| was)\b[^.!?\n]{0,60}/iu,
  /\b(?:it|this|that) (?:isn['’]t|wasn['’]t)\b[^.!?\n]{1,80}?[,.;:—–]\s*(?:it|this|that)(?:['’]s| is| was)\b[^.!?\n]{0,60}/iu,
];
const EM_DASH = /—/g;
const EMOJI_LINE = /^\s*\p{Extended_Pictographic}/u;
const LINK = /(?:\bhttps?:\/\/|\bwww\.)\S+/i;

/** Au-delà de ces seuils, la répétition trahit la machine. */
export const AI_TELL_LIMITS = { emDashes: 2, emojiLines: 3, shortQuestions: 2 } as const;

function shortQuestions(lines: readonly string[]): string[] {
  // « Le résultat ? », « Pourquoi ? » : une question de 1 à 3 mots, suivie de sa propre réponse.
  return lines
    .slice(0, -1)
    .flatMap((line) => line.match(/(?:^|[.!?…]\s+)((?:[\p{L}’'-]+\s+){0,2}[\p{L}’'-]+\s?\?)(?=\s|$)/gu) ?? [])
    .map((q) => q.replace(/^[.!?…]\s+/u, '').trim());
}

/**
 * Tics d'un texte. `ignoreFrom` : texte écrit par une personne (retouche, reprise) ; un tic
 * qu'il contenait déjà n'est pas reproché, car c'est sa façon d'écrire.
 */
export function findAiTells(text: string, options: { readonly ignoreFrom?: string } = {}): AiTell[] {
  const tells = detect(text);
  if (options.ignoreFrom === undefined || options.ignoreFrom.trim() === '') return tells;
  const human = detect(options.ignoreFrom);
  return tells.filter((t) => !human.some((h) => h.code === t.code && (t.code !== 'stock_phrase' || h.excerpt === t.excerpt)));
}

function detect(text: string): AiTell[] {
  const tells: AiTell[] = [];
  const normalized = ` ${normalizeForComparison(text)} `;
  for (const phrase of [...AI_STOCK_PHRASES, ...AI_STOCK_PHRASES_EN]) {
    if (normalized.includes(` ${normalizeForComparison(phrase)} `)) {
      tells.push({
        code: 'stock_phrase',
        message: `Formule toute faite, typique des textes écrits par une IA : « ${phrase} ». Dis la même chose avec des mots concrets, ou supprime-la.`,
        label: `Formule toute faite : « ${phrase} »`,
        tip: 'Dites la même chose avec des mots concrets, ou supprimez-la.',
        excerpt: phrase,
      });
    }
  }

  const opposition = NOT_X_BUT_Y.map((regex) => regex.exec(text)?.[0]).find((match) => match !== undefined);
  if (opposition !== undefined) {
    tells.push({
      code: 'not_x_but_y',
      message: `Opposition « ce n’est pas X, c’est Y », tournure très reconnaissable des textes écrits par une IA (« ${opposition.trim().slice(0, 100)} »). Affirme directement l’idée.`,
      label: `Opposition « ce n’est pas X, c’est Y » : « ${opposition.trim().slice(0, 100)} »`,
      tip: 'Affirmez directement l’idée.',
      excerpt: opposition.trim(),
    });
  }

  const dashes = text.match(EM_DASH)?.length ?? 0;
  if (dashes >= AI_TELL_LIMITS.emDashes) {
    tells.push({
      code: 'em_dashes',
      message: `${dashes} tirets cadratins (—) : leur répétition signale un texte écrit par une IA. Remplace-les par une virgule, deux-points ou un point.`,
      label: `${dashes} tirets cadratins (—)`,
      tip: 'Remplacez-les par une virgule, deux-points ou un point.',
      excerpt: '—',
    });
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  const emojiLines = lines.filter((l) => EMOJI_LINE.test(l));
  if (emojiLines.length >= AI_TELL_LIMITS.emojiLines) {
    tells.push({
      code: 'emoji_list',
      message: `${emojiLines.length} lignes commencent par un emoji : la liste à emojis est la marque des posts écrits par une IA. Écris des phrases, ou une liste simple.`,
      label: `Liste à emojis (${emojiLines.length} lignes)`,
      tip: 'Écrivez des phrases, ou une liste simple.',
      excerpt: emojiLines[0]?.slice(0, 80) ?? '',
    });
  }

  const questions = shortQuestions(lines);
  if (questions.length >= AI_TELL_LIMITS.shortQuestions) {
    tells.push({
      code: 'rhetorical_questions',
      message: `Questions-réponses en série (${questions.map((q) => `« ${q} »`).join(', ')}) : procédé typique des textes écrits par une IA. Enchaîne les idées sans te poser de questions.`,
      label: `Questions-réponses en série : ${questions.map((q) => `« ${q} »`).join(', ')}`,
      tip: 'Enchaînez les idées sans vous poser de questions.',
      excerpt: questions.join(' '),
    });
  }

  const last = [...lines].reverse().find((l) => !LINK.test(l));
  if (last !== undefined) {
    const key = normalizeForComparison(last);
    if (HOLLOW_CLOSINGS_EXACT.has(key) || HOLLOW_CLOSINGS_START.some((start) => key.startsWith(start))) {
      tells.push({
        code: 'hollow_closing',
        message: `La dernière ligne est une relance générique (« ${last} »). S’il faut une question, pose-la sur le sujet précis du post.`,
        label: `Relance générique en dernière ligne : « ${last} »`,
        tip: 'S’il faut une question, posez-la sur le sujet précis du post.',
        excerpt: last,
      });
    }
  }
  return tells;
}

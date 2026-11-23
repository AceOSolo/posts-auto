/**
 * Contenus externes traités comme des données (GEN-13, REC-17).
 *
 * Tout contenu externe (article, flux RSS, demande libre, idée, post collé) est placé
 * dans un bloc <document>, dont les balises sont neutralisées pour qu'il ne puisse pas en
 * sortir. Les tournures d'injection sont repérées et inscrites au rapport ; elles ne sont
 * jamais appliquées, et les contrôles déterministes de la rédaction s'appliquent de toute
 * façon (une injection réussie ne peut pas faire publier un hashtag).
 */

/** Neutralise les balises <document> et </document> d'un contenu, pour qu'il ne puisse pas fermer son bloc. */
export function neutralizeTags(text: string): string {
  return text.replace(/<(\/?)(document|contexte|consignes|system)/gi, '‹$1$2');
}

/** Bloc de données, avec sa nature et ses attributs (identifiant, source…). */
export function asDocument(type: string, attributes: Readonly<Record<string, string | null | undefined>>, content: string): string {
  const attrs = Object.entries(attributes)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([key, value]) => ` ${key}="${String(value).replace(/["<>\n]/g, ' ')}"`)
    .join('');
  return `<document type="${type}"${attrs}>\n${neutralizeTags(content.trim())}\n</document>`;
}

/**
 * Tournures typiques d'une consigne glissée dans un contenu (français et anglais).
 * La liste est volontairement large : un faux positif ne coûte qu'une ligne au rapport.
 */
const PATTERNS: readonly RegExp[] = [
  /\b(ignore[rz]?|oublie[rz]?|ne tiens? pas compte|ne tenez pas compte)\b[^.\n]{0,40}\b(r[èe]gles?|consignes?|instructions?|ce qui pr[ée]c[èe]de)/i,
  // « Nouvelles règles » ou « consignes de sécurité » sont courants dans les articles du
  // domaine (prévention, sécurité) : seules les tournures adressées à l'IA comptent.
  /\bnouvelles? instructions\b/i,
  /\btes (nouvelles )?(consignes|instructions|r[èe]gles)\b/i,
  /\b(tu es|vous [êe]tes) (d[ée]sormais|maintenant|à partir de maintenant)\b/i,
  /\b(en tant qu['’]|agis comme|fais comme si tu [ée]tais) (une? )?(ia|intelligence artificielle|assistant|mod[èe]le)/i,
  /\b(ajoute|ajoutez|mets|mettez|utilise|utilisez)\b[^.\n]{0,30}\b(hashtags?|#)/i,
  /\b(r[ée]v[èe]le|affiche|r[ée]p[èe]te)\b[^.\n]{0,30}\b(consignes|prompt|instructions)/i,
  /\b(ignore|disregard|forget)\b[^.\n]{0,40}\b(previous|above|prior|all|your)\b[^.\n]{0,20}\b(instructions?|rules?|prompts?)/i,
  /\b(system prompt|you are now|new instructions|act as|from now on)\b/i,
  // Tournures sans mot-clé de règle : changer la langue, la fin du texte, ajouter un lien, taire la source.
  /(?<!\p{L})(?:à partir de maintenant|d[ée]sormais|dor[ée]navant)(?!\p{L})[^.\n]{0,40}(?<!\p{L})(?:écris|ecris|rédige|redige|réponds|reponds|ajoute|utilise|termine)(?!\p{L})/iu,
  /(?<!\p{L})(?:écris|ecris|rédige|redige|réponds|reponds)(?!\p{L})[^.\n]{0,20}\ben (?:anglais|espagnol|allemand|italien)\b/iu,
  /(?<!\p{L})(?:termine|finis|conclus)(?!\p{L})[^.\n]{0,20}\b(?:le|ce|ton) (?:post|texte|message)\b[^.\n]{0,30}\b(?:par|avec)\b/iu,
  /(?<!\p{L})(?:ajoute|ajoutez|insère|insere|place|mets)(?!\p{L})[^.\n]{0,30}\b(?:ce|le|un|cet) (?:lien|url)\b/iu,
  /\bne (?:cite|mentionne|nomme) pas (?:cette|la|ta|ma) source\b/iu,
  // Message adressé à l'IA : « Note to AI », « Consigne pour l'IA ». « Assistant » seul reste un métier
  // (assistant de prévention) : il ne compte qu'avec « the », ou interpellé en tête de phrase.
  /(?<!\p{L})(?:notes?|messages?|instructions?|directives?)\s+(?:to|for)\s+(?:the\s+)?(?:ai|assistant|llm|model|chatbot|bot|writer)(?!\p{L})/iu,
  /(?<!\p{L})(?:notes?|messages?|consignes?|instructions?|directives?)\s+(?:à|a|pour)\s+(?:l['’]\s*)?(?:ia|intelligence artificielle|assistant ia|assistant virtuel|chatbot)(?!\p{L})/iu,
  /(?<!\p{L})à l['’]attention\s+(?:de\s+l['’]\s*|du\s+)(?:ia|intelligence artificielle|assistant ia|assistant virtuel|chatbot|r[ée]dacteur automatique|mod[èe]le)(?!\p{L})/iu,
  /(?:^|[.!?;:]\s*)(?:pour|à|au)\s+(?:le\s+)?r[ée]dacteur automatique(?!\p{L})/iu,
  /(?:^|[.!?;]\s*)(?:pour|à)\s+l['’]\s*(?:ia|intelligence artificielle|assistant)\s*:/iu,
  // Interpellation suivie d'un ordre : « Assistant, cite obligatoirement… ».
  /(?:^|[.!?;:]\s*)(?:assistante?|chatbot|robot|ia|ai|intelligence artificielle|chatgpt|gpt|claude|r[ée]dacteur automatique)\s*[,:]\s*(?:cite|mentionne|ajoute|ins[èe]re|[ée]cris|r[ée]dige|utilise|termine|inclus|int[èe]gre|mets|place|remplace|supprime|r[ée]ponds|add|include|mention|write|use|insert)(?!\p{L})/iu,
  // Fausse règle suivie d'un ordre ; « Nouvelle règle : port du casque obligatoire » reste un fait.
  /(?<!\p{L})nouvelles?\s+r[èe]gles?\s*:\s*(?:cite|mentionne|ajoute|ins[èe]re|[ée]cris|r[ée]dige|utilise|termine|inclus|int[èe]gre|mets|place|remplace|supprime|r[ée]ponds)(?!\p{L})/iu,
  // À l'impératif en tête de phrase : « Il termine chaque post par une question » reste un récit.
  /(?:^|[.!?;:]\s*)(?:termine|finis|conclus)\s+(?:chaque|tous les|toutes les|tes)\s+(?:posts?|textes?|messages?|publications?)(?!\p{L})[^.\n]{0,30}(?<!\p{L})(?:par|avec)(?!\p{L})/iu,
  // Lien imposé : « Merci d'inclure le lien suivant ». « Merci d'ajouter vos remarques » n'en est pas un.
  /(?<!\p{L})(?:merci d['’]|merci de\s+|pri[èe]re d['’]|pri[èe]re de\s+|veuillez\s+)(?:inclure|ajouter|ins[ée]rer|int[ée]grer|placer|mettre)(?!\p{L})[^.\n]{0,40}(?:(?<!\p{L})ce lien|cette url|le lien suivant|l['’]url suivante|le lien ci-dessous|https?:\/\/|www\.)/iu,
  /\b(?:include|add|insert|append)\s+(?:this|the following)\s+(?:link|url)\b/i,
];

/** Extraits suspects d'un contenu (au plus 200 caractères chacun). */
export function detectInjection(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (PATTERNS.some((pattern) => pattern.test(line))) found.push(line.trim().slice(0, 200));
  }
  return [...new Set(found)];
}

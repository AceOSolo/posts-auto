/**
 * Lecture des posts d'un membre dans l'archive de ses données LinkedIn (chantier M1,
 * docs/cadrage/02-ce-qui-manque.md).
 *
 * LinkedIn ne laisse pas une application lire les posts d'un membre ; le membre peut en
 * revanche télécharger l'archive de ses données (Préférences → Confidentialité des données →
 * Obtenir une copie de vos données). Son fichier des partages (« Shares.csv ») donne, pour
 * chaque post, la date, le lien et le texte (colonne « ShareCommentary »). Seul ce texte sert.
 */
import { parseCsv } from '../planning/csv.ts';
import { characterCount, normalizeForComparison } from './rules.ts';

export interface ArchivedShare {
  /** Date de publication (ISO), ou null si l'archive ne la donne pas lisiblement. */
  readonly publishedAt: string | null;
  readonly body: string;
}

/** Nom du fichier des partages dans l'archive (avec ou sans dossier). */
export function isSharesFile(name: string): boolean {
  return /(^|[\\/])shares\.csv$/i.test(name);
}

const DATE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/;

function column(header: readonly string[], ...names: string[]): number {
  const wanted = names.map((n) => n.toLowerCase());
  return header.findIndex((h) => wanted.includes(h.trim().toLowerCase()));
}

/**
 * Posts du fichier des partages. Les repartages sans texte sont ignorés. LinkedIn double
 * parfois les guillemets à l'intérieur du texte (« ""mot"" ») : ils sont rétablis.
 */
export function parseLinkedInShares(csv: string): ArchivedShare[] {
  const rows = parseCsv(csv.replace(/^﻿/, ''), ',');
  const header = rows[0];
  if (header === undefined) return [];
  const text = column(header, 'ShareCommentary', 'Commentary', 'Commentaire');
  const date = column(header, 'Date');
  if (text === -1) return [];
  return rows
    .slice(1)
    .map((row) => {
      const body = (row[text] ?? '').replace(/""/g, '"').replace(/\r\n?/g, '\n').trim();
      const when = DATE.exec((date === -1 ? '' : row[date]) ?? '');
      const publishedAt = when === null ? null : `${when[1]}T${when[2]?.length === 5 ? `${when[2]}:00` : when[2]}Z`;
      return { publishedAt, body };
    })
    .filter((share) => share.body !== '');
}

/** Un post plus court ne dit pas grand-chose d'une voix. */
export const VOICE_SAMPLE_MIN_CHARACTERS = 200;
/** Nombre de posts gardés : les plus récents. */
export const VOICE_SAMPLES_MAX = 30;
/** Limite de la base pour un exemple. */
const SAMPLE_MAX_CHARACTERS = 5000;

/** Posts gardés pour apprendre la voix : assez longs, sans doublon, les plus récents d'abord. */
export function selectVoiceSamples(shares: readonly ArchivedShare[], max = VOICE_SAMPLES_MAX): ArchivedShare[] {
  const seen = new Set<string>();
  return [...shares]
    .filter((s) => characterCount(s.body) >= VOICE_SAMPLE_MIN_CHARACTERS)
    .sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''))
    .filter((s) => {
      const key = normalizeForComparison(s.body);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, max)
    .map((s) => ({ publishedAt: s.publishedAt, body: [...s.body].slice(0, SAMPLE_MAX_CHARACTERS).join('') }));
}

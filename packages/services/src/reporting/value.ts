/**
 * Bilan de valeur (chantier M7, docs/cadrage/02-ce-qui-manque.md) : ce que Rostra a apporté à
 * l'espace, en données produites par le service lui-même (utilisables sans réserve LinkedIn) :
 * la série de semaines publiées, les posts publiés et le temps de rédaction évité.
 *
 * Temps évité : posts publiés × minutes par post (paramètre du back-office, 45 par défaut).
 * C'est une estimation, présentée comme telle.
 */
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { workspaceRole } from '../access.ts';
import { loadPlatformSettings } from '../admin/platform.ts';
import { NotFoundError } from '../errors.ts';

export interface ValueSummary {
  /** Semaines d'affilée avec au moins un post publié (la semaine en cours compte si elle en a déjà un). */
  readonly streakWeeks: number;
  readonly publishedTotal: number;
  readonly publishedLast30Days: number;
  /** Heures de rédaction évitées depuis le début, arrondies. */
  readonly hoursSaved: number;
  readonly minutesPerPost: number;
}

const parisDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * Lundi de la semaine d'une date, à l'heure de Paris, en AAAA-MM-JJ : une réponse envoyée le
 * lundi à 0 h 30 compte pour la nouvelle semaine, pas pour la précédente.
 */
export function weekKey(date: Date): string {
  const day = new Date(`${parisDay.format(date)}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

/** Série de semaines publiées, à partir des dates de publication. */
export function publishingStreak(publishedAt: readonly Date[], now: Date): number {
  const weeks = new Set(publishedAt.map(weekKey));
  const cursor = new Date(`${weekKey(now)}T00:00:00Z`);
  // La semaine en cours n'est pas finie : sans post, la série s'arrête à la précédente.
  if (!weeks.has(weekKey(cursor))) cursor.setUTCDate(cursor.getUTCDate() - 7);
  let streak = 0;
  while (weeks.has(weekKey(cursor))) {
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 7);
  }
  return streak;
}

/** Bilan d'un espace, lu par le code système (récapitulatif du lundi). */
export async function workspaceValue(trx: Tx, workspaceId: string, now: Date): Promise<ValueSummary> {
  const { minutes_per_post: minutesPerPost } = await loadPlatformSettings(trx);
  const rows = await trx
    .selectFrom('posts')
    .select('published_at')
    .where('workspace_id', '=', workspaceId)
    .where('status', '=', 'publie')
    .where('published_at', 'is not', null)
    .execute();
  const dates = rows.map((r) => r.published_at as Date);
  const since = now.getTime() - 30 * 86_400_000;
  return {
    streakWeeks: publishingStreak(dates, now),
    publishedTotal: dates.length,
    publishedLast30Days: dates.filter((d) => d.getTime() >= since).length,
    hoursSaved: Math.round((dates.length * minutesPerPost) / 60),
    minutesPerPost,
  };
}

/** Bilan affiché à un membre de l'espace (Accueil). */
export async function valueSummary(db: Database, userId: string, workspaceId: string, now: Date): Promise<ValueSummary> {
  await asUser(db, userId, async (trx) => {
    if ((await workspaceRole(trx, userId, workspaceId)) === null) throw new NotFoundError('Espace');
  });
  return asSystem(db, (trx) => workspaceValue(trx, workspaceId, now));
}

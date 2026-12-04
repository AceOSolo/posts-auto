/**
 * Animation des ambassadeurs (chantier M11, décision D5 ; docs/cadrage/02-ce-qui-manque.md).
 *
 * - Pour tous les membres : les chiffres de l'équipe sur le trimestre (posts publiés, personnes
 *   qui ont publié, série de semaines).
 * - Classement nominatif : seulement les personnes qui ont choisi d'y figurer, et seulement si
 *   elles sont au moins deux. Remis à zéro chaque trimestre (un classement s'use au-delà).
 * - Uniquement des données produites par Rostra (posts publiés), jamais des statistiques
 *   LinkedIn de profil (L7).
 */
import { type Database, asSystem, asUser } from '@posts-auto/db';
import { workspaceRole } from '../access.ts';
import { NotFoundError } from '../errors.ts';
import { publishingStreak } from './value.ts';

export interface TeamActivity {
  /** Premier jour du trimestre (AAAA-MM-JJ). */
  readonly quarterStart: string;
  readonly published: number;
  readonly streakWeeks: number;
  /** Titulaires d'un profil, et parmi eux ceux qui ont publié ce trimestre. */
  readonly holders: number;
  readonly activeHolders: number;
  /** Classement des volontaires ; vide s'ils sont moins de deux. */
  readonly leaderboard: readonly { readonly name: string; readonly published: number; readonly me: boolean }[];
  readonly me: { readonly published: number; readonly optedIn: boolean; readonly isHolder: boolean };
}

export function quarterStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), Math.floor(now.getUTCMonth() / 3) * 3, 1));
}

/** Volontaires nécessaires pour qu'un classement ait un sens. */
export const LEADERBOARD_MIN_PEOPLE = 2;

export async function teamActivity(db: Database, userId: string, workspaceId: string, now: Date): Promise<TeamActivity> {
  await asUser(db, userId, async (trx) => {
    if ((await workspaceRole(trx, userId, workspaceId)) === null) throw new NotFoundError('Espace');
  });
  const since = quarterStart(now);
  return asSystem(db, async (trx) => {
    const posts = await trx
      .selectFrom('posts as p')
      .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
      .select(['p.published_at', 'a.holder_user_id', 'a.kind'])
      .where('p.workspace_id', '=', workspaceId)
      .where('p.status', '=', 'publie')
      .where('p.published_at', 'is not', null)
      .execute();
    const quarter = posts.filter((p) => (p.published_at as Date).getTime() >= since.getTime());
    const holders = await trx
      .selectFrom('social_accounts as a')
      .innerJoin('users as u', 'u.id', 'a.holder_user_id')
      .leftJoin('workspace_members as m', (join) => join.onRef('m.user_id', '=', 'a.holder_user_id').onRef('m.workspace_id', '=', 'a.workspace_id'))
      .select(['a.holder_user_id', 'u.full_name', 'u.email', 'm.leaderboard_opt_in'])
      .where('a.workspace_id', '=', workspaceId)
      .where('a.kind', '=', 'profile')
      .where('a.status', 'not in', ['revoked'])
      .execute();
    const byPerson = new Map<string, { name: string; optIn: boolean }>();
    for (const h of holders) if (h.holder_user_id !== null) byPerson.set(h.holder_user_id, { name: h.full_name ?? h.email, optIn: h.leaderboard_opt_in === true });
    const publishedBy = (person: string) => quarter.filter((p) => p.kind === 'profile' && p.holder_user_id === person).length;
    const volunteers = [...byPerson.entries()].filter(([, v]) => v.optIn).map(([id, v]) => ({ name: v.name, published: publishedBy(id), me: id === userId }));
    const membership = await trx.selectFrom('workspace_members').select('leaderboard_opt_in').where('workspace_id', '=', workspaceId).where('user_id', '=', userId).executeTakeFirst();
    return {
      quarterStart: since.toISOString().slice(0, 10),
      published: quarter.length,
      streakWeeks: publishingStreak(posts.map((p) => p.published_at as Date), now),
      holders: byPerson.size,
      activeHolders: [...byPerson.keys()].filter((id) => publishedBy(id) > 0).length,
      leaderboard: volunteers.length >= LEADERBOARD_MIN_PEOPLE ? volunteers.sort((a, b) => b.published - a.published || a.name.localeCompare(b.name, 'fr')) : [],
      me: { published: publishedBy(userId), optedIn: membership?.leaderboard_opt_in === true, isHolder: byPerson.has(userId) },
    };
  });
}

/** Chacun choisit pour lui-même d'apparaître dans le classement de l'espace. */
export async function setLeaderboardOptIn(db: Database, userId: string, workspaceId: string, optIn: boolean): Promise<void> {
  const updated = await asSystem(db, (trx) =>
    trx.updateTable('workspace_members').set({ leaderboard_opt_in: optIn }).where('workspace_id', '=', workspaceId).where('user_id', '=', userId).returning('user_id').executeTakeFirst(),
  );
  if (updated === undefined) throw new NotFoundError('Espace');
}

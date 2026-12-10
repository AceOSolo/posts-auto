/**
 * Animation des ambassadeurs (chantier M11, décision D5 ; docs/cadrage/02-ce-qui-manque.md).
 *
 * - Pour tous les membres : les chiffres de l'équipe sur le trimestre (posts publiés, personnes
 *   qui ont publié, série de semaines).
 * - Classement nominatif : seulement les personnes qui ont choisi d'y figurer, et seulement si
 *   elles sont au moins deux. Remis à zéro chaque trimestre (un classement s'use au-delà).
 * - Défi du mois : un objectif collectif fixé par le propriétaire ou un administrateur (posts
 *   publiés sur les profils de l'équipe dans le mois), sans aucun chiffre individuel.
 * - Uniquement des données produites par Rostra (posts publiés), jamais des statistiques
 *   LinkedIn de profil (L7).
 */
import { DEFAULT_WORKSPACE_CALENDAR, startOfLocalMonth } from '@posts-auto/core';
import { type Database, asSystem, asUser } from '@posts-auto/db';
import { workspaceRole } from '../access.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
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
  readonly challenge: TeamChallenge;
}

export interface TeamChallenge {
  /** Objectif du mois ; null sans défi. */
  readonly target: number | null;
  /** Posts publiés sur les profils de l'équipe depuis le 1er du mois. */
  readonly published: number;
  /** Premier jour du mois (AAAA-MM-JJ) et jours restants, aujourd'hui compris. */
  readonly monthStart: string;
  readonly daysLeft: number;
  /** Objectif proposé quand il n'y en a pas : deux posts par titulaire. */
  readonly suggested: number;
  /** Le propriétaire ou un administrateur fixe le défi. */
  readonly canEdit: boolean;
}

export const TEAM_GOAL_MAX = 500;
/** Posts par titulaire et par mois, pour l'objectif proposé. */
const SUGGESTED_PER_HOLDER = 2;

export function quarterStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), Math.floor(now.getUTCMonth() / 3) * 3, 1));
}

/** Volontaires nécessaires pour qu'un classement ait un sens. */
export const LEADERBOARD_MIN_PEOPLE = 2;

/** Début du mois à Paris : le défi du 1er commence à minuit, pas à 1 h ou 2 h. */
export function monthStart(now: Date): Date {
  return startOfLocalMonth(now, DEFAULT_WORKSPACE_CALENDAR);
}

const parisDay = new Intl.DateTimeFormat('en-CA', { timeZone: DEFAULT_WORKSPACE_CALENDAR.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });

export async function teamActivity(db: Database, userId: string, workspaceId: string, now: Date): Promise<TeamActivity> {
  const role = await asUser(db, userId, async (trx) => {
    const found = await workspaceRole(trx, userId, workspaceId);
    if (found === null) throw new NotFoundError('Espace');
    return found;
  });
  const since = quarterStart(now);
  const month = monthStart(now);
  const nextMonth = monthStart(new Date(month.getTime() + 32 * 86_400_000));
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
    const goal = (await trx.selectFrom('workspaces').select('team_goal_posts').where('id', '=', workspaceId).executeTakeFirstOrThrow()).team_goal_posts;
    const challenge: TeamChallenge = {
      target: goal,
      published: posts.filter((p) => p.kind === 'profile' && p.holder_user_id !== null && (p.published_at as Date).getTime() >= month.getTime()).length,
      monthStart: parisDay.format(month),
      daysLeft: Math.ceil((nextMonth.getTime() - now.getTime()) / 86_400_000),
      suggested: Math.min(TEAM_GOAL_MAX, Math.max(1, byPerson.size * SUGGESTED_PER_HOLDER)),
      canEdit: role === 'owner' || role === 'admin',
    };
    return {
      quarterStart: since.toISOString().slice(0, 10),
      published: quarter.length,
      streakWeeks: publishingStreak(posts.map((p) => p.published_at as Date), now),
      holders: byPerson.size,
      activeHolders: [...byPerson.keys()].filter((id) => publishedBy(id) > 0).length,
      leaderboard: volunteers.length >= LEADERBOARD_MIN_PEOPLE ? volunteers.sort((a, b) => b.published - a.published || a.name.localeCompare(b.name, 'fr')) : [],
      me: { published: publishedBy(userId), optedIn: membership?.leaderboard_opt_in === true, isHolder: byPerson.has(userId) },
      challenge,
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

/** Défi du mois : fixé, changé ou retiré (null) par le propriétaire ou un administrateur de l'espace. */
export async function setTeamGoal(db: Database, userId: string, workspaceId: string, target: number | null): Promise<void> {
  const role = await asUser(db, userId, (trx) => workspaceRole(trx, userId, workspaceId));
  if (role === null) throw new NotFoundError('Espace');
  if (role !== 'owner' && role !== 'admin') throw new ForbiddenError('team_goal');
  if (target !== null && (!Number.isInteger(target) || target < 1 || target > TEAM_GOAL_MAX)) throw new RefusedError('objectif_invalide', `L’objectif va de 1 à ${TEAM_GOAL_MAX} posts.`);
  await asSystem(db, (trx) => trx.updateTable('workspaces').set({ team_goal_posts: target }).where('id', '=', workspaceId).execute());
}

/**
 * M5, décision D1 : statistiques des profils LinkedIn, lues en direct à l'ouverture de l'écran.
 * LinkedIn interdit de garder ces chiffres plus de 48 heures : rien n'est écrit en base, seul un
 * cache en mémoire de quelques minutes évite de rappeler LinkedIn à chaque rechargement.
 *
 * Qui voit quoi (matrice 3.3, R-M5-b) : le titulaire du profil et ses délégués, et personne
 * d'autre ; un éditeur ou un administrateur qui n'est pas délégué ne voit rien. Les droits sont
 * vérifiés à chaque lecture, avant le cache. Les chiffres n'entrent ni dans l'export ni dans le
 * rapport mensuel (D4, R-M5-d) : ces deux sorties lisent la table post_stats, que ce module ne
 * touche pas.
 */
import { type Database, asSystem, asUser } from '@posts-auto/db';
import { type LinkedInStats, MEMBER_ANALYTICS_SCOPE, type MemberTotals } from '@posts-auto/linkedin';
import { statsVisibleAccounts, workspaceRole } from '../access.ts';
import type { TokenCrypto } from '../accounts/pages.ts';
import { hasPlanFeature } from '../billing/entitlements.ts';

/** Période des totaux du profil. */
export const PROFILE_STATS_DAYS = 30;
/** Posts récents dont les chiffres sont lus, pour garder l'écran rapide. */
export const PROFILE_STATS_POSTS = 10;
const CACHE_TTL_MS = 15 * 60_000;
const CACHE_MAX = 500;
const CONCURRENCY = 4;

export interface LivePostFigures {
  readonly postId: string;
  readonly publishedAt: Date;
  readonly excerpt: string;
  readonly url: string | null;
  readonly impressions: number | null;
  readonly reactions: number | null;
}

export interface LiveProfileFigures {
  readonly status: 'ok';
  readonly totals: MemberTotals | null;
  readonly posts: readonly LivePostFigures[];
  readonly readAt: Date;
}

/**
 * - hidden : la personne n'a pas le droit de voir ces chiffres (ou le compte n'est pas un profil) ;
 * - not_included : la formule de l'espace ne comprend pas les statistiques ;
 * - reconnect : connexion LinkedIn absente, expirée ou retirée ;
 * - permission : la connexion n'autorise pas la lecture des statistiques ;
 * - unavailable : LinkedIn ne répond pas, ou ne donne pas ces chiffres.
 */
export type ProfileFiguresResult = LiveProfileFigures | { readonly status: 'hidden' | 'not_included' | 'reconnect' | 'permission' | 'unavailable' };

export interface ProfileStatsDeps {
  readonly stats: LinkedInStats;
  readonly cipher: TokenCrypto;
}

interface CacheEntry {
  readonly expires: number;
  readonly value: Promise<ProfileFiguresResult>;
}

/** En mémoire seulement : jamais en base, perdu au redémarrage (D1). */
const cache = new Map<string, CacheEntry>();

function cached(key: string, now: Date, load: () => Promise<ProfileFiguresResult>): Promise<ProfileFiguresResult> {
  const hit = cache.get(key);
  if (hit !== undefined && hit.expires > now.getTime()) return hit.value;
  if (cache.size >= CACHE_MAX) {
    for (const [k, entry] of cache) if (entry.expires <= now.getTime()) cache.delete(k);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  }
  const value = load();
  cache.set(key, { expires: now.getTime() + CACHE_TTL_MS, value });
  // Un échec n'est pas gardé : la lecture suivante réessaie.
  void value.then(
    (result) => {
      if (result.status !== 'ok') cache.delete(key);
    },
    () => cache.delete(key),
  );
  return value;
}

/** Vide le cache (tests, déconnexion d'un compte). */
export function forgetProfileFigures(accountId?: string): void {
  if (accountId === undefined) cache.clear();
  else for (const key of cache.keys()) if (key.endsWith(`:${accountId}`)) cache.delete(key);
}

/** Le profil, si la personne a le droit d'en voir les statistiques (titulaire ou délégué). */
function visibleProfile(db: Database, userId: string, accountId: string) {
  return asUser(db, userId, async (trx) => {
    const row = await trx.selectFrom('social_accounts').select(['id', 'kind', 'workspace_id', 'status']).where('id', '=', accountId).executeTakeFirst();
    if (row === undefined || row.kind !== 'profile') return null;
    const role = await workspaceRole(trx, userId, row.workspace_id);
    return (await statsVisibleAccounts(trx, userId, row.workspace_id, role)).has(accountId) ? row : null;
  });
}

/** Pour l'écran : faut-il réserver une place aux statistiques de ce profil ? Sans appel à LinkedIn. */
export async function canSeeProfileFigures(db: Database, userId: string, accountId: string): Promise<boolean> {
  return (await visibleProfile(db, userId, accountId)) !== null;
}

/** Droits, formule et connexion : le jeton déchiffré, ou la raison de ne rien lire. */
async function access(
  db: Database,
  cipher: TokenCrypto,
  userId: string,
  accountId: string,
  now: Date,
): Promise<{ readonly accessToken: string; readonly workspaceId: string } | { readonly status: 'hidden' | 'not_included' | 'reconnect' | 'permission' }> {
  const account = await visibleProfile(db, userId, accountId);
  if (account === null) return { status: 'hidden' };
  return asSystem(db, async (trx) => {
    if (!(await hasPlanFeature(trx, account.workspace_id, 'statistiques', now))) return { status: 'not_included' as const };
    const token = await trx.selectFrom('social_tokens').select(['access_token_enc', 'expires_at', 'revoked_at', 'scopes']).where('account_id', '=', accountId).executeTakeFirst();
    if (account.status === 'revoked' || token === undefined || token.revoked_at !== null || token.expires_at.getTime() <= now.getTime()) return { status: 'reconnect' as const };
    if (!token.scopes.includes(MEMBER_ANALYTICS_SCOPE)) return { status: 'permission' as const };
    try {
      return { accessToken: cipher.decrypt(token.access_token_enc, accountId), workspaceId: account.workspace_id };
    } catch {
      return { status: 'reconnect' as const };
    }
  });
}

async function inBatches<T, R>(items: readonly T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += size) results.push(...(await Promise.all(items.slice(i, i + size).map(run))));
  return results;
}

const excerptOf = (body: string | null) => {
  const line = (body ?? '').split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
};

/** Fiche du compte : totaux des 30 derniers jours et chiffres des derniers posts publiés. */
export async function liveProfileFigures(db: Database, deps: ProfileStatsDeps, userId: string, accountId: string, now: Date): Promise<ProfileFiguresResult> {
  const granted = await access(db, deps.cipher, userId, accountId, now);
  if ('status' in granted) return granted;
  return cached(`fiche:${accountId}`, now, async () => {
    if (deps.stats.memberTotals === undefined || deps.stats.memberPostFigures === undefined) return { status: 'unavailable' };
    const posts = await asSystem(db, (trx) =>
      trx
        .selectFrom('posts as p')
        .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
        .select(['p.id', 'p.published_at', 'p.external_post_urn', 'p.external_post_url', 'v.body'])
        .where('p.account_id', '=', accountId)
        .where('p.status', '=', 'publie')
        .where('p.external_post_urn', 'is not', null)
        .where('p.published_at', 'is not', null)
        .orderBy('p.published_at', 'desc')
        .limit(PROFILE_STATS_POSTS)
        .execute(),
    );
    try {
      const from = new Date(now.getTime() - PROFILE_STATS_DAYS * 86_400_000);
      const totals = await deps.stats.memberTotals({ accessToken: granted.accessToken, from, to: now });
      const figures = await inBatches(posts, CONCURRENCY, (post) => deps.stats.memberPostFigures?.({ accessToken: granted.accessToken, postUrn: post.external_post_urn as string }) ?? Promise.resolve(null));
      if (totals === null && figures.every((f) => f === null)) return { status: 'unavailable' };
      return {
        status: 'ok',
        totals,
        readAt: now,
        posts: posts.map((post, i) => ({
          postId: post.id,
          publishedAt: post.published_at as Date,
          excerpt: excerptOf(post.body),
          url: post.external_post_url,
          impressions: figures[i]?.impressions ?? null,
          reactions: figures[i]?.reactions ?? null,
        })),
      };
    } catch {
      return { status: 'unavailable' };
    }
  });
}

/** Accueil : totaux des 30 derniers jours de chaque profil de l'espace que la personne peut voir. */
export async function liveProfileTotals(
  db: Database,
  deps: ProfileStatsDeps,
  userId: string,
  workspaceId: string,
  now: Date,
): Promise<readonly { readonly accountId: string; readonly name: string; readonly result: ProfileFiguresResult }[]> {
  const profiles = await asUser(db, userId, async (trx) => {
    const role = await workspaceRole(trx, userId, workspaceId);
    const visible = await statsVisibleAccounts(trx, userId, workspaceId, role);
    const rows = await trx
      .selectFrom('social_accounts')
      .select(['id', 'display_name', 'holder_user_id'])
      .where('workspace_id', '=', workspaceId)
      .where('kind', '=', 'profile')
      .where('status', '!=', 'revoked')
      .orderBy('display_name')
      .execute();
    // Son propre profil d'abord, puis ceux dont la personne est déléguée.
    return rows.filter((row) => visible.has(row.id)).sort((a, b) => Number(b.holder_user_id === userId) - Number(a.holder_user_id === userId));
  });
  return Promise.all(
    profiles.map(async (profile) => {
      const granted = await access(db, deps.cipher, userId, profile.id, now);
      const result: ProfileFiguresResult =
        'status' in granted
          ? granted
          : await cached(`totaux:${profile.id}`, now, async () => {
              if (deps.stats.memberTotals === undefined) return { status: 'unavailable' };
              try {
                const totals = await deps.stats.memberTotals({ accessToken: granted.accessToken, from: new Date(now.getTime() - PROFILE_STATS_DAYS * 86_400_000), to: now });
                return totals === null ? { status: 'unavailable' } : { status: 'ok', totals, posts: [], readAt: now };
              } catch {
                return { status: 'unavailable' };
              }
            });
      return { accountId: profile.id, name: profile.display_name ?? 'Profil', result };
    }),
  );
}

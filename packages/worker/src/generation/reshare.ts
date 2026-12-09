/**
 * M10 : relais d'un post de la page par les profils de l'espace. Le relais est un post du profil :
 * un commentaire court dans sa voix, sans visuel, publié comme repartage du post de la page.
 */
import type { EditorialRules } from '@posts-auto/core';
import type { Tx } from '@posts-auto/db';

export interface ReshareParent {
  readonly postId: string;
  readonly pageName: string;
  readonly text: string;
  /** URN LinkedIn du post de la page ; `null` tant qu'il n'est pas publié par Rostra. */
  readonly urn: string | null;
}

/** Commentaire de relais : 2 à 4 phrases, sans question imposée ni hashtag. */
export function reshareRules(rules: EditorialRules): EditorialRules {
  return { ...rules, minLength: 80, maxLength: 700, askQuestion: false, maxHashtags: 0 };
}

export async function loadReshareParent(trx: Tx, postId: string): Promise<ReshareParent | null> {
  const row = await trx
    .selectFrom('posts as p')
    .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
    .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
    .select(['p.id', 'p.status', 'p.external_post_urn', 'a.display_name', 'v.body'])
    .where('p.id', '=', postId)
    .executeTakeFirst();
  if (row === undefined) return null;
  return {
    postId: row.id,
    pageName: row.display_name ?? 'l’entreprise',
    text: row.body ?? '',
    urn: row.status === 'publie' ? row.external_post_urn : null,
  };
}

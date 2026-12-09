/**
 * M10 (docs/cadrage/02-ce-qui-manque.md) : un post publié par la page est proposé en relais aux
 * profils de l'espace. Rien n'est publié d'office : chaque profil reçoit un commentaire de relais
 * rédigé dans sa voix, que son titulaire valide, modifie ou refuse.
 */
import { API_PUBLISHABLE_ACCOUNT_STATUSES } from '@posts-auto/core';
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { canManageContent, workspaceRole } from '../access.ts';
import { audit } from '../audit.ts';
import { allowanceForWorkspace } from '../billing/allowance.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';

export interface ReshareOptions {
  /** Le post peut être proposé en relais : post de page, publié par Rostra, pas encore proposé. */
  readonly possible: boolean;
  /** Déjà proposé : profils sollicités. */
  readonly alreadyProposedTo: number | null;
  /** Profils qui recevraient la proposition. */
  readonly profiles: readonly { readonly accountId: string; readonly name: string }[];
}

/** Profils qui peuvent relayer : connectés, publiés par l'API, avec un titulaire pour valider. */
function reshareProfiles(trx: Tx, workspaceId: string) {
  return trx
    .selectFrom('social_accounts')
    .select(['id', 'display_name'])
    .where('workspace_id', '=', workspaceId)
    .where('kind', '=', 'profile')
    .where('publish_mode', '=', 'auto')
    .where('status', 'in', [...API_PUBLISHABLE_ACCOUNT_STATUSES])
    .where('holder_user_id', 'is not', null)
    .orderBy('display_name')
    .execute();
}

async function pagePost(trx: Tx, workspaceId: string, postId: string) {
  const post = await trx
    .selectFrom('posts as p')
    .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
    .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
    .select(['p.id', 'p.status', 'p.external_post_urn', 'a.kind', 'a.display_name', 'v.body'])
    .where('p.id', '=', postId)
    .where('p.workspace_id', '=', workspaceId)
    .executeTakeFirst();
  if (post === undefined) throw new NotFoundError('Post');
  return post;
}

async function proposedTo(trx: Tx, postId: string): Promise<number | null> {
  const request = await trx.selectFrom('post_requests').select('id').where('reshare_of_post_id', '=', postId).executeTakeFirst();
  if (request === undefined) return null;
  const accounts = await trx.selectFrom('request_accounts').select((eb) => eb.fn.countAll<string>().as('n')).where('request_id', '=', request.id).executeTakeFirstOrThrow();
  return Number(accounts.n);
}

/** Ce que l'écran du post affiche : le bouton, ou « proposé à N collègues ». */
export async function reshareOptions(db: Database, userId: string, workspaceId: string, postId: string): Promise<ReshareOptions> {
  return asUser(db, userId, async (trx) => {
    const role = await workspaceRole(trx, userId, workspaceId);
    const post = await pagePost(trx, workspaceId, postId);
    const isPagePost = post.kind === 'page' && post.status === 'publie' && post.external_post_urn !== null;
    if (role === null || !canManageContent(role) || !isPagePost) return { possible: false, alreadyProposedTo: null, profiles: [] };
    const already = await proposedTo(trx, postId);
    const profiles = (await reshareProfiles(trx, workspaceId)).map((p) => ({ accountId: p.id, name: p.display_name ?? 'Profil' }));
    return { possible: already === null && profiles.length > 0, alreadyProposedTo: already, profiles };
  });
}

/**
 * Propose le post de la page en relais aux profils de l'espace : une demande, un commentaire de
 * relais par profil, chacun au premier créneau libre de son compte et validé par son titulaire.
 */
export async function proposePageReshare(db: Database, userId: string, workspaceId: string, postId: string, now: Date): Promise<{ requestId: string; profiles: number }> {
  const allowance = await asSystem(db, (trx) => allowanceForWorkspace(trx, workspaceId, now));
  return asUser(db, userId, async (trx) => {
    const role = await workspaceRole(trx, userId, workspaceId);
    if (role === null || !canManageContent(role)) throw new ForbiddenError('proposeReshare');
    const post = await pagePost(trx, workspaceId, postId);
    if (post.kind !== 'page') throw new RefusedError('relais_page', 'Seuls les posts de la page se proposent en relais.');
    if (post.status !== 'publie') throw new RefusedError('relais_non_publie', 'Le post doit être publié avant d’être relayé.');
    if (post.external_post_urn === null) throw new RefusedError('relais_manuel', 'Ce post a été publié à la main : LinkedIn ne permet pas de le relayer depuis Rostra.');
    if ((await proposedTo(trx, postId)) !== null) throw new RefusedError('relais_deja_propose', 'Ce post a déjà été proposé en relais.');
    if (allowance.posts.remaining === 0) throw new RefusedError('redaction_quota', allowance.reason ?? allowance.limitReason);
    const profiles = await reshareProfiles(trx, workspaceId);
    if (profiles.length === 0) throw new RefusedError('relais_sans_profil', 'Aucun profil connecté ne peut relayer ce post.');
    const page = post.display_name ?? 'la page';
    const excerpt = (post.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const request = await trx
      .insertInto('post_requests')
      .values({
        workspace_id: workspaceId,
        title: `Relais du post de ${page}${excerpt === '' ? '' : ` : « ${excerpt}${(post.body ?? '').length > 120 ? '…' : ''} »`}`.slice(0, 300),
        raw_text: `Relayer le post de ${page} sur les profils de l’équipe.`,
        reshare_of_post_id: postId,
        created_by: userId,
        created_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx.insertInto('request_accounts').values(profiles.map((p) => ({ request_id: request.id, account_id: p.id, workspace_id: workspaceId }))).execute();
    await audit(trx, { workspaceId, actorUserId: userId, action: 'relais.propose', entity: 'post', entityId: postId, details: { profiles: profiles.length }, at: now });
    return { requestId: request.id, profiles: profiles.length };
  });
}

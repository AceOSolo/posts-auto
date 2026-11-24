/**
 * Notifications créées par les tâches de fond (section 5.12). Elles sont enregistrées ici ;
 * leur envoi par e-mail est fait par une tâche dédiée, selon les préférences (NOT-01).
 */
import type { Tx } from '@posts-auto/db';
import { enqueueTeamChat } from '@posts-auto/services';

/** Titulaire du compte et validateurs délégués (ROL-01) : ceux qui décident de ses posts. */
export async function deciders(trx: Tx, accountId: string): Promise<string[]> {
  const holder = await trx.selectFrom('social_accounts').select('holder_user_id').where('id', '=', accountId).executeTakeFirst();
  const delegates = await trx.selectFrom('account_delegates').select('user_id').where('account_id', '=', accountId).execute();
  return [...new Set([holder?.holder_user_id, ...delegates.map((d) => d.user_id)].filter((id): id is string => typeof id === 'string'))];
}

/**
 * Ceux à prévenir pour une décision à prendre sur un post. Un compte sans titulaire ni validateur
 * n'a personne pour décider : ce sont alors les administrateurs qui reçoivent l'alerte, marquée
 * `noDecider` pour leur dire quoi faire (choisir un validateur, et non valider eux-mêmes).
 */
export async function decidersOrManagers(trx: Tx, workspaceId: string, accountId: string): Promise<{ readonly userIds: string[]; readonly extra: { readonly noDecider?: true; readonly workspaceId?: string } }> {
  const userIds = await deciders(trx, accountId);
  if (userIds.length > 0) return { userIds, extra: {} };
  return { userIds: await alertRecipients(trx, workspaceId, accountId), extra: { noDecider: true, workspaceId } };
}

/** Titulaire du compte, délégués, administrateurs de l'espace, propriétaires de l'organisation. */
export async function alertRecipients(trx: Tx, workspaceId: string, accountId: string): Promise<string[]> {
  const decidingUsers = await deciders(trx, accountId);
  const admins = await trx
    .selectFrom('workspace_members')
    .select('user_id')
    .where('workspace_id', '=', workspaceId)
    .where('role', '=', 'admin')
    .execute();
  const owners = await trx
    .selectFrom('org_members as o')
    .innerJoin('workspaces as w', 'w.org_id', 'o.org_id')
    .select('o.user_id')
    .where('w.id', '=', workspaceId)
    .where('o.role', '=', 'owner')
    .execute();
  return [...new Set([...decidingUsers, ...admins.map((r) => r.user_id), ...owners.map((r) => r.user_id)])];
}

export async function notify(
  trx: Tx,
  userIds: readonly string[],
  workspaceId: string,
  kind: string,
  payload: Record<string, unknown>,
  channels: readonly ('email' | 'in_app')[],
): Promise<void> {
  const rows = userIds.flatMap((userId) =>
    channels.map((channel) => ({ user_id: userId, workspace_id: workspaceId, kind, channel, payload: JSON.stringify(payload) })),
  );
  if (rows.length > 0) await trx.insertInto('notifications').values(rows).execute();
  // Messagerie d'équipe (Slack, Teams) : un message par événement, pas un par personne.
  if (kind === 'posts_prets') await enqueueTeamChat(trx, workspaceId, 'a_valider', { count: payload['count'] });
  if (kind === 'publication_erreur') await enqueueTeamChat(trx, workspaceId, 'erreurs', { postId: payload['postId'], message: payload['message'] });
}

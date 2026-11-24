/**
 * Retour en validation décidé par le système : un post validé, ou dont la relance est annulée,
 * ne partira pas sans nouvelle décision. Ceux qui décident en sont prévenus et les rappels
 * repartent. À appeler sur une ligne verrouillée, sans envoi en cours.
 */
import { type AbandonReason, type PostStatus, applyPostCommand } from '@posts-auto/core';
import type { Tx } from '@posts-auto/db';
import { RefusedError } from '../errors.ts';
import { recoverSlot } from './slot-recovery.ts';

export type RevalidationCause = 'marqueur' | 'modification' | 'visuel' | 'visuel_demande' | 'visuel_echec' | 'visuel_ancien' | 'deconnexion';

export interface RevalidatedPost {
  readonly id: string;
  readonly workspace_id: string;
  readonly account_id: string;
  readonly status: PostStatus;
}

/** Administrateurs de l'espace et propriétaires de l'organisation. */
export async function workspaceManagers(trx: Tx, workspaceId: string): Promise<string[]> {
  const admins = await trx.selectFrom('workspace_members').select('user_id').where('workspace_id', '=', workspaceId).where('role', '=', 'admin').execute();
  const owners = await trx
    .selectFrom('org_members as o')
    .innerJoin('workspaces as w', 'w.org_id', 'o.org_id')
    .select('o.user_id')
    .where('w.id', '=', workspaceId)
    .where('o.role', '=', 'owner')
    .execute();
  return [...new Set([...admins, ...owners].map((row) => row.user_id))];
}

/** Renvoie false si le statut du post ne permet pas ce retour. */
export async function sendBackToValidation(
  trx: Tx,
  post: RevalidatedPost,
  reason: string,
  cause: RevalidationCause,
  now: Date,
  options: { readonly exceptUserId?: string } = {},
): Promise<boolean> {
  const command = post.status === 'valide' ? ({ type: 'withdraw', reason } as const) : ({ type: 'requireRevalidation', reason } as const);
  const result = applyPostCommand({ status: post.status, hasBlockingMarkers: false }, command, { kind: 'system' }, now);
  if (!result.ok) return false;
  await trx
    .updateTable('posts')
    .set({ status: result.status, reminders_sent: [], next_publish_attempt_at: null, publish_lease_until: null, publish_resume_until: null, last_error: null, published_manually: false, manual_send_id: null })
    .where('id', '=', post.id)
    .execute();
  await trx
    .insertInto('post_status_history')
    .values({ workspace_id: post.workspace_id, post_id: post.id, from_status: post.status, to_status: result.status, actor_kind: 'system', reason, at: now })
    .execute();
  await alertDeciders(trx, post, cause, options);
  return true;
}

/** Ceux qui décident du post sont prévenus ; sans personne pour décider, les administrateurs. */
export async function alertDeciders(
  trx: Tx,
  post: Pick<RevalidatedPost, 'id' | 'workspace_id' | 'account_id'>,
  cause: RevalidationCause,
  options: { readonly exceptUserId?: string } = {},
): Promise<void> {
  const { name, userIds } = await decidersOf(trx, post.account_id);
  const noDecider = userIds.length === 0;
  const targets = noDecider ? await workspaceManagers(trx, post.workspace_id) : userIds;
  const recipients = targets.filter((id) => id !== options.exceptUserId);
  if (recipients.length === 0) return;
  const payload = JSON.stringify({ postId: post.id, accountName: name, cause, ...(noDecider && { noDecider: true, workspaceId: post.workspace_id }) });
  await trx
    .insertInto('notifications')
    .values(recipients.flatMap((userId) => (['email', 'in_app'] as const).map((channel) => ({ user_id: userId, workspace_id: post.workspace_id, kind: 'post_a_revalider', channel, payload }))))
    .execute();
}

/** Ceux qui décident du compte. */
async function decidersOf(trx: Tx, accountId: string): Promise<{ readonly name: string | null; readonly userIds: readonly string[] }> {
  const account = await trx.selectFrom('social_accounts').select(['holder_user_id', 'display_name']).where('id', '=', accountId).executeTakeFirst();
  const delegates = await trx.selectFrom('account_delegates').select('user_id').where('account_id', '=', accountId).execute();
  const userIds = [...new Set([account?.holder_user_id, ...delegates.map((d) => d.user_id)])].filter((id): id is string => typeof id === 'string');
  return { name: account?.display_name ?? null, userIds };
}

export interface FailedPost extends RevalidatedPost {
  readonly scheduled_at: Date;
  readonly must_publish_by: Date | null;
}

/**
 * LNK-05 : un post en erreur qui doit être revalidé. Il n'occupait plus son créneau : il reprend
 * le sien ou un autre. Sans aucun créneau possible, il sort du circuit avec une alerte : il ne
 * reste jamais en erreur, d'où une reconnexion ou un clic le ferait repartir.
 */
export async function sendFailedPostBackToValidation(
  trx: Tx,
  post: FailedPost,
  reason: string,
  cause: RevalidationCause,
  now: Date,
  options: { readonly exceptUserId?: string; readonly stopReason?: AbandonReason } = {},
): Promise<'a_valider' | 'abandonne'> {
  try {
    const slot = await recoverSlot(trx, post, now);
    if (slot.kind !== 'free') await trx.updateTable('posts').set({ scheduled_at: slot.at, week_start: slot.weekStart }).where('id', '=', post.id).execute();
  } catch (error) {
    if (!(error instanceof RefusedError)) throw error;
    const stopReason = options.stopReason ?? (error.code === 'evenement_passe' ? 'evenement_passe' : 'plus_de_creneau');
    const result = applyPostCommand({ status: post.status, hasBlockingMarkers: false }, { type: 'stopRetry', reason: stopReason, details: reason }, { kind: 'system' }, now);
    if (!result.ok) throw error;
    await trx.updateTable('posts').set({ status: result.status, next_publish_attempt_at: null, publish_lease_until: null, publish_resume_until: null, last_error: null, published_manually: false, manual_send_id: null }).where('id', '=', post.id).execute();
    await trx
      .insertInto('post_status_history')
      .values({ workspace_id: post.workspace_id, post_id: post.id, from_status: post.status, to_status: result.status, actor_kind: 'system', reason: result.change.reason, at: now })
      .execute();
    // Tout le monde est prévenu, l'auteur du geste compris : il ne s'attend pas à cette sortie.
    const { name, userIds } = await decidersOf(trx, post.account_id);
    const noDecider = userIds.length === 0;
    const recipients = noDecider ? await workspaceManagers(trx, post.workspace_id) : userIds;
    if (recipients.length > 0) {
      const payload = JSON.stringify({ postId: post.id, reason: stopReason, accountName: name, validated: true, ...(noDecider && { noDecider: true, workspaceId: post.workspace_id }) });
      await trx
        .insertInto('notifications')
        .values(recipients.flatMap((userId) => (['email', 'in_app'] as const).map((channel) => ({ user_id: userId, workspace_id: post.workspace_id, kind: 'post_abandonne', channel, payload }))))
        .execute();
    }
    return 'abandonne';
  }
  await sendBackToValidation(trx, post, reason, cause, now, options.exceptUserId === undefined ? {} : { exceptUserId: options.exceptUserId });
  return 'a_valider';
}

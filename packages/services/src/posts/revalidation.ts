/**
 * Retour en validation décidé par le système : un post validé, ou dont la relance est annulée,
 * ne partira pas sans nouvelle décision. Ceux qui décident en sont prévenus et les rappels
 * repartent. À appeler sur une ligne verrouillée, sans envoi en cours.
 */
import { type PostStatus, applyPostCommand } from '@posts-auto/core';
import type { Tx } from '@posts-auto/db';

export type RevalidationCause = 'marqueur' | 'modification' | 'visuel' | 'deconnexion';

export interface RevalidatedPost {
  readonly id: string;
  readonly workspace_id: string;
  readonly account_id: string;
  readonly status: PostStatus;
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
    .set({ status: result.status, reminders_sent: [], next_publish_attempt_at: null, publish_lease_until: null, publish_resume_until: null, last_error: null })
    .where('id', '=', post.id)
    .execute();
  await trx
    .insertInto('post_status_history')
    .values({ workspace_id: post.workspace_id, post_id: post.id, from_status: post.status, to_status: result.status, actor_kind: 'system', reason, at: now })
    .execute();

  const account = await trx.selectFrom('social_accounts').select(['holder_user_id', 'display_name']).where('id', '=', post.account_id).executeTakeFirst();
  const delegates = await trx.selectFrom('account_delegates').select('user_id').where('account_id', '=', post.account_id).execute();
  const recipients = [...new Set([account?.holder_user_id, ...delegates.map((d) => d.user_id)])].filter((id): id is string => typeof id === 'string' && id !== options.exceptUserId);
  if (recipients.length > 0) {
    const payload = JSON.stringify({ postId: post.id, accountName: account?.display_name ?? null, cause });
    await trx
      .insertInto('notifications')
      .values(recipients.flatMap((userId) => (['email', 'in_app'] as const).map((channel) => ({ user_id: userId, workspace_id: post.workspace_id, kind: 'post_a_revalider', channel, payload }))))
      .execute();
  }
  return true;
}

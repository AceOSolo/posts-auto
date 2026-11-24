import { asUser } from '@posts-auto/db';
import { RefusedError, invitationMail, issueInvitationLink } from '@posts-auto/services';
import { appUrl, database, mailer } from './context.ts';

/**
 * Envoie le lien de connexion d'une personne invitée : 7 jours pour une première visite, 15
 * minutes pour un compte déjà actif. Le texte dit ce qu'elle vient faire.
 */
export async function sendInvitation(inviterId: string, workspaceId: string, email: string, memberRole: string | null, now: Date, purpose: 'connecter' | 'valider' | null = null): Promise<void> {
  const context = await asUser(database(), inviterId, async (trx) => ({
    workspace: await trx.selectFrom('workspaces').select('name').where('id', '=', workspaceId).executeTakeFirstOrThrow(),
    inviter: await trx.selectFrom('users').select('full_name').where('id', '=', inviterId).executeTakeFirst(),
  }));
  const link = await issueInvitationLink(database(), email, now);
  if (link.kind !== 'send') throw new RefusedError('trop', 'Trop de demandes de lien.');
  const url = `${appUrl()}/connexion/lien?jeton=${encodeURIComponent(link.token)}`;
  await mailer().send({ to: { email }, ...invitationMail({ appUrl: appUrl(), recipientName: null }, url, context.workspace.name, context.inviter?.full_name ?? null, link.validDays, memberRole, purpose), tag: 'invitation' });
}

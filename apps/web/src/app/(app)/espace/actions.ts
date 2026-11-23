'use server';

import {
  changeMemberRole,
  ForbiddenError,
  grantSupportAccess,
  invitationMail,
  invitationTarget,
  inviteMember,
  issueInvitationLink,
  MEMBER_ROLES,
  type MemberRole,
  NotFoundError,
  RefusedError,
  removeMember,
  removeTeamChat,
  revokeSupportAccess,
  setAccountPaused,
  askHolderToReconnect,
  getTeamChat,
  setDelegates,
  setTeamChat,
  testTeamChat,
} from '@posts-auto/services';
import { asUser } from '@posts-auto/db';
import { revalidatePath } from 'next/cache';
import { notFound, redirect } from 'next/navigation';
import { appUrl, database, mailer, tokenCipher } from '../../../server/context.ts';
import { requireUserId } from '../../../server/session.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Page des intégrations (messagerie, support), où reviennent les actions qui en partent. */
const INTEGRATIONS = '/integrations';

async function run(workspaceId: string, action: (userId: string, now: Date) => Promise<string>, page = '', root = '/espace'): Promise<never> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  let message: string;
  try {
    message = await action(userId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else if (error instanceof RefusedError) message = error.code;
    else throw error;
  }
  revalidatePath(`${root}/${workspaceId}${page}`);
  redirect(`${root}/${workspaceId}${page}?message=${encodeURIComponent(message)}`);
}

function role(value: FormDataEntryValue | null): MemberRole {
  return MEMBER_ROLES.includes(value as MemberRole) ? (value as MemberRole) : 'contributor';
}

/** ONB-07 : invitation, puis envoi d'un lien de connexion à la personne invitée. */
export async function inviteAction(workspaceId: string, formData: FormData): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    const invited = await inviteMember(
      database(),
      userId,
      workspaceId,
      { email: String(formData.get('email') ?? ''), fullName: String(formData.get('nom') ?? ''), role: role(formData.get('role')) },
      now,
    );
    const context = await asUser(database(), userId, async (trx) => ({
      workspace: await trx.selectFrom('workspaces').select('name').where('id', '=', workspaceId).executeTakeFirstOrThrow(),
      inviter: await trx.selectFrom('users').select('full_name').where('id', '=', userId).executeTakeFirst(),
      member: await trx.selectFrom('workspace_members').select('role').where('workspace_id', '=', workspaceId).where('user_id', '=', invited.userId).executeTakeFirst(),
    }));
    await sendInvitation(invited.email, context.workspace.name, context.inviter?.full_name ?? null, context.member?.role ?? null, now);
    return invited.alreadyMember ? 'deja-membre' : 'invite';
  });
}

/** Lien valable 7 jours pour une première visite, 15 minutes pour un compte déjà actif. Le texte suit le rôle. */
async function sendInvitation(email: string, workspaceName: string, inviterName: string | null, memberRole: string | null, now: Date): Promise<void> {
  const link = await issueInvitationLink(database(), email, now);
  if (link.kind !== 'send') throw new RefusedError('trop', 'Trop de demandes de lien.');
  const url = `${appUrl()}/connexion/lien?jeton=${encodeURIComponent(link.token)}`;
  await mailer().send({ to: { email }, ...invitationMail({ appUrl: appUrl(), recipientName: null }, url, workspaceName, inviterName, link.validDays, memberRole), tag: 'invitation' });
}

/** Renvoie l'invitation d'une personne qui ne s'est pas encore connectée. */
export async function resendInvitationAction(workspaceId: string, memberId: string): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    if (!UUID.test(memberId)) throw new NotFoundError('Membre');
    const target = await invitationTarget(database(), userId, workspaceId, memberId);
    const context = await asUser(database(), userId, async (trx) => ({
      workspace: await trx.selectFrom('workspaces').select('name').where('id', '=', workspaceId).executeTakeFirstOrThrow(),
      inviter: await trx.selectFrom('users').select('full_name').where('id', '=', userId).executeTakeFirst(),
    }));
    await sendInvitation(target.email, context.workspace.name, context.inviter?.full_name ?? null, target.role, now);
    return 'invitation-renvoyee';
  });
}

export async function changeRoleAction(workspaceId: string, memberId: string, formData: FormData): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    if (!UUID.test(memberId)) throw new NotFoundError('Membre');
    await changeMemberRole(database(), userId, workspaceId, memberId, role(formData.get('role')), now);
    return 'role-change';
  });
}

export async function removeMemberAction(workspaceId: string, memberId: string): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    if (!UUID.test(memberId)) throw new NotFoundError('Membre');
    const removal = await removeMember(database(), userId, workspaceId, memberId, now);
    return removal.disconnected > 0 ? 'membre-retire-profil' : 'membre-retire';
  });
}

/** ROL-01 : cases cochées = validateurs délégués du compte. */
export async function delegatesAction(workspaceId: string, accountId: string, formData: FormData): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    if (!UUID.test(accountId)) throw new NotFoundError('Compte');
    const ids = formData.getAll('delegue').map(String).filter((id) => UUID.test(id));
    await setDelegates(database(), userId, accountId, ids, now);
    return 'delegues-enregistres';
  }, '', '/comptes');
}

export async function pauseAction(workspaceId: string, accountId: string, formData: FormData): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    if (!UUID.test(accountId)) throw new NotFoundError('Compte');
    const status = await setAccountPaused(database(), userId, accountId, formData.get('pause') === 'oui', now);
    return status === 'paused' ? 'compte-en-pause' : status === 'connected' ? 'compte-repris' : 'compte-repris-expire';
  }, '', '/comptes');
}

/** Compte d'un collègue à reconnecter : seul le titulaire peut le faire, on le lui demande. */
export async function askReconnectAction(workspaceId: string, accountId: string): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    if (!UUID.test(accountId)) throw new NotFoundError('Compte');
    await askHolderToReconnect(database(), userId, accountId, now);
    return 'reconnexion-demandee';
  }, '', '/comptes');
}

/** ADM-02 : accord pour une intervention du support, limité dans le temps. */
export async function grantSupportAction(workspaceId: string, formData: FormData): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    await grantSupportAccess(database(), userId, workspaceId, { hours: Number.parseInt(String(formData.get('heures') ?? ''), 10), reason: String(formData.get('motif') ?? '') }, now);
    return 'support-accorde';
  }, INTEGRATIONS);
}

export async function revokeSupportAction(workspaceId: string, grantId: string): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    if (!UUID.test(grantId)) throw new NotFoundError('Accès');
    await revokeSupportAccess(database(), userId, workspaceId, grantId, now);
    return 'support-retire';
  }, INTEGRATIONS);
}

/**
 * Messagerie d'équipe : réglages d'un canal déjà relié. Aucun nouveau canal ne se crée ici,
 * car cela demanderait au client de fabriquer un webhook.
 */
export async function saveTeamChatAction(workspaceId: string, formData: FormData): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    const cipher = tokenCipher();
    if (cipher === null) return 'chiffrement-non-configure';
    if ((await getTeamChat(database(), userId, workspaceId)) === null) return 'messagerie_absente';
    await setTeamChat(
      database(),
      cipher,
      userId,
      workspaceId,
      { provider: String(formData.get('messagerie') ?? ''), url: String(formData.get('adresse') ?? ''), events: formData.getAll('evenements').map(String) },
      now,
    );
    return 'messagerie-reliee';
  }, INTEGRATIONS);
}

export async function testTeamChatAction(workspaceId: string): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    await testTeamChat(database(), userId, workspaceId, now);
    return 'messagerie-essai';
  }, INTEGRATIONS);
}

export async function removeTeamChatAction(workspaceId: string): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    await removeTeamChat(database(), userId, workspaceId, now);
    return 'messagerie-retiree';
  }, INTEGRATIONS);
}

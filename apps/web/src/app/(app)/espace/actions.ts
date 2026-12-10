'use server';

import {
  changeMemberRole,
  firstSubmission,
  ForbiddenError,
  grantSupportAccess,
  invitationTarget,
  inviteMember,
  MEMBER_ROLES,
  type MemberRole,
  NotFoundError,
  RefusedError,
  removeMember,
  removeTeamChat,
  revokeSupportAccess,
  sendSupportRequest,
  supportRequestEmail,
  setAccountPaused,
  askHolderToReconnect,
  getTeamChat,
  isManagedByAgency,
  setDelegates,
  setTeamChat,
  SUBMIT_TOKEN_FIELD,
  submissionToken,
  testTeamChat,
} from '@posts-auto/services';
import { asUser } from '@posts-auto/db';
import { revalidatePath } from 'next/cache';
import { notFound, redirect } from 'next/navigation';
import { appUrl, database, mailer, tokenCipher } from '../../../server/context.ts';
import { sendInvitation } from '../../../server/invitations.ts';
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
      { email: String(formData.get('email') ?? ''), fullName: String(formData.get('nom') ?? ''), role: role(formData.get('role')), submission: submissionToken(formData.get(SUBMIT_TOKEN_FIELD)) },
      now,
    );
    // X2-08 : même envoi reçu deux fois, un seul e-mail et le même message de réussite.
    if (!invited.repeated) {
      const member = await asUser(database(), userId, (trx) => trx.selectFrom('workspace_members').select('role').where('workspace_id', '=', workspaceId).where('user_id', '=', invited.userId).executeTakeFirst());
      await sendInvitation(userId, workspaceId, invited.email, member?.role ?? null, now);
    }
    return invited.alreadyMember ? 'deja-membre' : 'invite';
  });
}

/** Renvoie l'invitation d'une personne qui ne s'est pas encore connectée. */
export async function resendInvitationAction(workspaceId: string, memberId: string, formData: FormData): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    if (!UUID.test(memberId)) throw new NotFoundError('Membre');
    const target = await invitationTarget(database(), userId, workspaceId, memberId);
    if (await firstSubmission(database(), userId, 'invitation-renvoi', submissionToken(formData.get(SUBMIT_TOKEN_FIELD)), { workspaceId, memberId }, now)) {
      await sendInvitation(userId, workspaceId, target.email, target.role, now);
    }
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
  }, accountPage(accountId, formData), '/comptes');
}

export async function pauseAction(workspaceId: string, accountId: string, formData: FormData): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    if (!UUID.test(accountId)) throw new NotFoundError('Compte');
    const status = await setAccountPaused(database(), userId, accountId, formData.get('pause') === 'oui', now);
    if (status === 'paused') return (await isManagedByAgency(database(), userId, workspaceId)) ? 'compte-en-pause-client' : 'compte-en-pause';
    return status === 'connected' ? 'compte-repris' : 'compte-repris-expire';
  }, accountPage(accountId, formData), '/comptes');
}

/** Réglage fait depuis la fiche du compte : on y revient. */
function accountPage(accountId: string, formData: FormData): string {
  return formData.get('retour') === 'fiche' && UUID.test(accountId) ? `/fiche/${accountId}` : '';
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

/**
 * M14 : message au support depuis Mon compte › Support. Il part au support de Rostra, ou à
 * l'agence pour le contact d'un client d'agence ; une réponse va directement à la personne.
 */
export async function contactSupportAction(workspaceId: string, formData: FormData): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    const receipt = await sendSupportRequest(database(), userId, workspaceId, { topic: String(formData.get('sujet') ?? ''), message: String(formData.get('message') ?? '') }, now);
    const mail = supportRequestEmail(receipt, appUrl());
    const support = process.env['SUPPORT_EMAIL']?.trim() || 'support@exemple.invalid';
    // Une agence sans propriétaire joignable : la demande revient au support de Rostra.
    const recipients = receipt.agencyEmails.length > 0 ? receipt.agencyEmails : [support];
    for (const email of recipients) {
      await mailer().send({ to: { email }, ...mail, tag: 'support', replyTo: { email: receipt.fromEmail, name: receipt.fromName } });
    }
    return receipt.routedTo === 'agence' ? 'message-agence-envoye' : 'message-support-envoye';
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

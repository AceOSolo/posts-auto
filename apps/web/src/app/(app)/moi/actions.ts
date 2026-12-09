'use server';

import { RefusedError, cancelAccountDeletion, emailChangeMail, passwordChangedMail, removePassword, requestAccountDeletion, requestEmailChange, revokeConnectedAssistant, setPassword, updateMyName } from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { appUrl, database, mailer } from '../../../server/context.ts';
import { forgetPasswordMethod } from '../../../server/login-method.ts';
import { requirePersonalSession } from '../../../server/session.ts';

async function run(action: (userId: string, now: Date) => Promise<string>): Promise<never> {
  const userId = await requirePersonalSession('/moi', { mfaOverdueAllowed: true });
  let message: string;
  try {
    message = await action(userId, new Date());
  } catch (error) {
    if (error instanceof RefusedError) message = error.code;
    else throw error;
  }
  revalidatePath('/', 'layout');
  redirect(`/moi?message=${encodeURIComponent(message)}`);
}

export async function updateNameAction(form: FormData): Promise<void> {
  await run(async (userId) => {
    await updateMyName(database(), userId, String(form.get('nom') ?? ''));
    return 'nom-enregistre';
  });
}

/** Le lien part vers la nouvelle adresse ; le message est le même si elle est déjà prise. */
export async function requestEmailChangeAction(form: FormData): Promise<void> {
  await run(async (userId, now) => {
    const request = await requestEmailChange(database(), userId, String(form.get('email') ?? ''), now);
    if (request.kind === 'send') {
      const url = `${appUrl()}/moi/email?jeton=${encodeURIComponent(request.token)}`;
      await mailer().send({ to: { email: request.email }, ...emailChangeMail({ appUrl: appUrl(), recipientName: null }, url), tag: 'changement-email' });
    }
    return 'email-confirmation-envoyee';
  });
}

export async function requestDeletionAction(form: FormData): Promise<void> {
  await run(async (userId, now) => {
    await requestAccountDeletion(database(), userId, String(form.get('confirmation') ?? ''), now);
    return 'suppression-compte-programmee';
  });
}

/** M17 : l'assistant perd l'accès aussitôt ; ses jetons ne servent plus. */
export async function revokeAssistantAction(grantId: string): Promise<void> {
  await run(async (userId, now) => {
    await revokeConnectedAssistant(database(), userId, grantId, now);
    return 'assistant-retire';
  });
}

export async function cancelDeletionAction(): Promise<void> {
  await run(async (userId, now) => {
    await cancelAccountDeletion(database(), userId, now);
    return 'suppression-compte-annulee';
  });
}

/** Mot de passe choisi ou remplacé ; la personne est prévenue par e-mail. */
export async function setPasswordAction(form: FormData): Promise<void> {
  await run(async (userId, now) => {
    const result = await setPassword(database(), userId, String(form.get('mot-de-passe') ?? ''), String(form.get('confirmation') ?? ''), now);
    const change = result.replaced ? 'modifie' : 'defini';
    await mailer().send({ to: { email: result.email }, ...passwordChangedMail({ appUrl: appUrl(), recipientName: null }, change), tag: 'mot-de-passe' });
    return `mot-de-passe-${change}`;
  });
}

/** Retour à la connexion par lien seule. */
export async function removePasswordAction(): Promise<void> {
  await run(async (userId) => {
    const removed = await removePassword(database(), userId);
    if (removed !== null) await mailer().send({ to: { email: removed.email }, ...passwordChangedMail({ appUrl: appUrl(), recipientName: null }, 'retire'), tag: 'mot-de-passe' });
    // Cet appareil ne propose plus le mot de passe à la connexion.
    await forgetPasswordMethod();
    return 'mot-de-passe-retire';
  });
}

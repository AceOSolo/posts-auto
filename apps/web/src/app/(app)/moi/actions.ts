'use server';

import { RefusedError, cancelAccountDeletion, emailChangeMail, requestAccountDeletion, requestEmailChange, updateMyName } from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { appUrl, database, mailer } from '../../../server/context.ts';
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

export async function cancelDeletionAction(): Promise<void> {
  await run(async (userId, now) => {
    await cancelAccountDeletion(database(), userId, now);
    return 'suppression-compte-annulee';
  });
}

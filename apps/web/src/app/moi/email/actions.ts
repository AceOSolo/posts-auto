'use server';

import { confirmEmailChange, emailChangedMail, syncBillingEmails } from '@posts-auto/services';
import { redirect } from 'next/navigation';
import { appUrl, billing, database, mailer } from '../../../server/context.ts';
import { clearSessionCookie } from '../../../server/session.ts';

/** Le clic sur « Confirmer » applique le changement ; l'ancienne adresse est prévenue. */
export async function confirmEmailAction(form: FormData): Promise<void> {
  const result = await confirmEmailChange(database(), String(form.get('jeton') ?? ''), new Date());
  if (result === null) redirect('/connexion?message=email_lien');
  await mailer()
    .send({ to: { email: result.oldEmail }, ...emailChangedMail({ appUrl: appUrl(), recipientName: null }, result.newEmail), tag: 'changement-email' })
    .catch(() => undefined);
  // L'adresse reste notée en cas d'échec : la tâche de facturation la renverra à Stripe.
  const provider = billing();
  if (provider !== null) await syncBillingEmails(database(), provider).catch(() => undefined);
  await clearSessionCookie();
  redirect('/connexion?message=email-change');
}

'use server';

import { SUBMIT_TOKEN_FIELD, type SignupRequest, confirmSignup, loginLinkMail, renewSignup, requestSignup, signupMail, submissionToken, workspaceOfUsedSignup } from '@posts-auto/services';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { appUrl, database, mailer } from '../../server/context.ts';
import { currentUserId, setSessionCookie } from '../../server/session.ts';

async function clientIp(): Promise<string | undefined> {
  const forwarded = (await headers()).get('x-forwarded-for');
  const ip = forwarded?.split(',')[0]?.trim();
  return ip && /^[\d.:a-f]+$/i.test(ip) ? ip : undefined;
}

/**
 * ONB-01 : demande d'inscription. Même message affiché que l'adresse soit nouvelle (lien de
 * confirmation) ou déjà inscrite (lien de connexion).
 */
export async function requestSignupAction(formData: FormData): Promise<void> {
  const text = (name: string) => String(formData.get(name) ?? '');
  const result = await requestSignup(
    database(),
    { email: text('email'), fullName: text('nom'), orgName: text('organisation'), orgKind: text('type'), termsAccepted: text('conditions') === 'oui', submission: submissionToken(formData.get(SUBMIT_TOKEN_FIELD)), referralCode: text('parrain'), source: text('depuis'), expressSampleId: text('exemple') },
    new Date(),
    await clientIp(),
  );
  await sendSignupMail(result);
}

/** Envoie le lien demandé, puis affiche le même message dans tous les cas. */
async function sendSignupMail(result: SignupRequest): Promise<never> {
  if (result.kind === 'invalid') redirect(`/inscription?message=inscription_${result.field}`);
  if (result.kind === 'rate_limited') redirect('/inscription?message=trop');
  if (result.kind === 'confirm') {
    const url = `${appUrl()}/inscription/confirmer?jeton=${encodeURIComponent(result.token)}`;
    await mailer().send({ to: { email: result.email, name: result.fullName }, ...signupMail({ appUrl: appUrl(), recipientName: result.fullName }, url), tag: 'inscription' });
  } else if (result.kind === 'login') {
    const url = `${appUrl()}/connexion/lien?jeton=${encodeURIComponent(result.token)}`;
    await mailer().send({ to: { email: result.email }, ...loginLinkMail({ appUrl: appUrl(), recipientName: null }, url), tag: 'connexion' });
  }
  redirect('/inscription?message=inscription-envoyee');
}

/** Lien expiré : un nouveau lien part à la même adresse, sans rien ressaisir ni l'afficher. */
export async function renewSignupAction(formData: FormData): Promise<void> {
  const result = await renewSignup(database(), String(formData.get('jeton') ?? ''), new Date(), await clientIp());
  if (result.kind === 'invalid') redirect('/inscription?message=inscription_lien');
  await sendSignupMail(result);
}

/** ONB-02 : le clic sur « Créer mon espace » crée l'organisation et ouvre la session. */
export async function confirmSignupAction(formData: FormData): Promise<void> {
  const token = String(formData.get('jeton') ?? '');
  const ip = await clientIp();
  const userAgent = (await headers()).get('user-agent') ?? undefined;
  const outcome = await confirmSignup(database(), token, new Date(), { ...(ip !== undefined && { ip }), ...(userAgent !== undefined && { userAgent }) });
  if (!outcome.ok) {
    // Double clic : le premier envoi vient d'ouvrir la session, on continue vers le démarrage.
    const userId = await currentUserId();
    const workspaceId = userId === null ? null : await workspaceOfUsedSignup(database(), token, userId);
    redirect(workspaceId === null ? '/inscription?message=inscription_lien' : `/demarrage/${workspaceId}`);
  }
  await setSessionCookie(outcome.session.sessionToken, outcome.session.expiresAt);
  redirect(outcome.created ? `/demarrage/${outcome.workspaceId}` : '/');
}

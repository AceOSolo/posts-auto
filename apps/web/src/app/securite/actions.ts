'use server';

import { safeReturnPath } from '@posts-auto/core';
import { RefusedError, cancelDeviceChange, confirmDeviceChange, confirmTotpSetup, disableTotp, regenerateRecoveryCodes, startDeviceChange, startTotpSetup, verifySessionMfa } from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { database, tokenCipher } from '../../server/context.ts';
import { RECOVERY_COOKIE } from '../../server/mfa.ts';
import { clearSessionCookie, currentSession, requirePersonalSession, requireUserId, sessionToken } from '../../server/session.ts';

const PRODUCTION = process.env.NODE_ENV === 'production';

function cipherOrFail() {
  const cipher = tokenCipher();
  if (cipher === null) redirect('/securite?message=chiffrement-non-configure');
  return cipher;
}

/** Codes de secours montrés une seule fois, dans un cookie chiffré de 10 minutes. */
async function showRecoveryCodes(userId: string, codes: readonly string[]): Promise<void> {
  (await cookies()).set(RECOVERY_COOKIE, Buffer.from(cipherOrFail().encrypt(codes.join(' '), `recovery:${userId}`)).toString('base64url'), {
    httpOnly: true,
    secure: PRODUCTION,
    sameSite: 'strict',
    path: '/securite',
    maxAge: 600,
  });
}

/** Refus d'un code : trop d'essais ferment la session, le reste s'affiche sur la page. */
async function refuse(error: RefusedError, anchor = ''): Promise<never> {
  if (error.code === 'code-trop-essais') {
    await clearSessionCookie();
    redirect('/connexion?message=code-trop-essais');
  }
  redirect(`/securite?message=${encodeURIComponent(error.code)}${anchor}`);
}

/** Affiche le code à scanner (nouveau secret). */
export async function startSetupAction(): Promise<void> {
  const userId = await requireUserId({ mfaOverdueAllowed: true });
  try {
    await startTotpSetup(database(), cipherOrFail(), userId, new Date());
  } catch (error) {
    if (error instanceof RefusedError) redirect(`/securite?message=${encodeURIComponent(error.code)}`);
    throw error;
  }
  // Un changement d'ancre seul ne recharge pas la page : l'adresse change pour afficher le code.
  revalidatePath('/securite');
  redirect('/securite?etape=code#mise-en-place');
}

/** Premier code : active la double authentification et montre les codes de secours. */
export async function confirmSetupAction(form: FormData): Promise<void> {
  const userId = await requireUserId({ mfaOverdueAllowed: true });
  const session = await currentSession();
  const cipher = cipherOrFail();
  let codes: string[];
  try {
    codes = await confirmTotpSetup(database(), cipher, userId, session?.sessionId ?? '', String(form.get('code') ?? ''), new Date());
  } catch (error) {
    if (error instanceof RefusedError) redirect(`/securite?etape=code&message=${encodeURIComponent(error.code)}#mise-en-place`);
    throw error;
  }
  await showRecoveryCodes(userId, codes);
  // Le blocage est levé : le menu revient autour de la page.
  revalidatePath('/securite', 'layout');
  redirect('/securite?message=mfa-activee');
}

/** « J'ai noté mes codes » : ils ne sont plus affichés. */
export async function hideRecoveryCodesAction(): Promise<void> {
  await requireUserId({ mfaOverdueAllowed: true });
  (await cookies()).delete({ name: RECOVERY_COOKIE, path: '/securite' });
  revalidatePath('/securite');
  redirect('/securite');
}

/** Nouveaux codes de secours, sur présentation d'un code valable. */
export async function regenerateCodesAction(form: FormData): Promise<void> {
  const userId = await requirePersonalSession('/securite', { mfaOverdueAllowed: true });
  const session = await currentSession();
  let codes: string[];
  try {
    codes = await regenerateRecoveryCodes(database(), cipherOrFail(), userId, session?.sessionId ?? '', String(form.get('code') ?? ''), new Date());
  } catch (error) {
    if (error instanceof RefusedError) return refuse(error);
    throw error;
  }
  await showRecoveryCodes(userId, codes);
  revalidatePath('/securite');
  redirect('/securite?message=codes-renouveles');
}

/** Changer de téléphone : l'ancien reste valable jusqu'à la confirmation. */
export async function startDeviceChangeAction(form: FormData): Promise<void> {
  const userId = await requirePersonalSession('/securite', { mfaOverdueAllowed: true });
  const session = await currentSession();
  try {
    await startDeviceChange(database(), cipherOrFail(), userId, session?.sessionId ?? '', String(form.get('code') ?? ''), new Date());
  } catch (error) {
    if (error instanceof RefusedError) return refuse(error);
    throw error;
  }
  revalidatePath('/securite');
  redirect('/securite?etape=appareil#nouvel-appareil');
}

export async function confirmDeviceChangeAction(form: FormData): Promise<void> {
  const userId = await requirePersonalSession('/securite', { mfaOverdueAllowed: true });
  let codes: string[];
  try {
    codes = await confirmDeviceChange(database(), cipherOrFail(), userId, String(form.get('code') ?? ''), new Date());
  } catch (error) {
    if (error instanceof RefusedError) return refuse(error, '#nouvel-appareil');
    throw error;
  }
  await showRecoveryCodes(userId, codes);
  revalidatePath('/securite');
  redirect('/securite?message=appareil-change');
}

export async function cancelDeviceChangeAction(): Promise<void> {
  const userId = await requirePersonalSession('/securite', { mfaOverdueAllowed: true });
  await cancelDeviceChange(database(), userId);
  revalidatePath('/securite');
  redirect('/securite');
}

export async function disableAction(form: FormData): Promise<void> {
  const userId = await requirePersonalSession('/securite', { mfaOverdueAllowed: true });
  try {
    await disableTotp(database(), cipherOrFail(), userId, String(form.get('code') ?? ''), new Date());
  } catch (error) {
    if (error instanceof RefusedError) redirect(`/securite?message=${encodeURIComponent(error.code)}`);
    throw error;
  }
  revalidatePath('/securite');
  redirect('/securite?message=mfa-desactivee');
}

/** Code saisi après la connexion par lien. */
export async function verifyCodeAction(form: FormData): Promise<void> {
  const back = safeReturnPath(form.get('retour'));
  const suffix = back === null ? '' : `&retour=${encodeURIComponent(back)}`;
  const token = await sessionToken();
  if (token === undefined) redirect(back === null ? '/connexion' : `/connexion?retour=${encodeURIComponent(back)}`);
  const outcome = await verifySessionMfa(database(), cipherOrFail(), token, String(form.get('code') ?? ''), new Date());
  if (outcome === 'ok') redirect(back ?? '/');
  if (outcome === 'revoked') {
    await clearSessionCookie();
    redirect(`/connexion?message=code-trop-essais${suffix}`);
  }
  redirect(`/connexion/code?message=code_faux${suffix}`);
}

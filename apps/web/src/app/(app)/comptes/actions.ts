'use server';

import { randomBytes } from 'node:crypto';
import { asUser } from '@posts-auto/db';
import { connectionScopes } from '@posts-auto/linkedin';
import { ForbiddenError, NotFoundError, RefusedError, SUBMIT_TOKEN_FIELD, confirmPageConnection, connectionApproval, connectionHolder, connectionLimit, decideConnectionRequest, disconnectAccount, inviteToConnect, isManagedByAgency, notifyConnectionLimit, profileConnectionLimit, requestConnectionApproval, requireCanConnectPages, requireCanConnectProfile, setAutoValidate, setPublishMode, submissionToken } from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { cookies, headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { database, linkedinCommunityApi, linkedinOAuth, tokenCipher } from '../../../server/context.ts';
import { sendInvitation } from '../../../server/invitations.ts';
import { OAUTH_COOKIE, type OAuthState, encodeOAuthState } from '../../../server/oauth-state.ts';
import { requireUserId } from '../../../server/session.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** LNK-01 : après le consentement (LNK-09), envoi vers LinkedIn. */
export async function startConnection(workspaceId: string, formData: FormData): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  await requireRight(workspaceId, requireCanConnectProfile);
  // Limite atteinte : on le dit avant LinkedIn, jamais au retour de l'autorisation (W2-05).
  const userId = await requireUserId();
  if ((await profileConnectionLimit(database(), userId, workspaceId, new Date())) !== null) redirect(`/comptes/${workspaceId}/connecter`);
  // X2-03 : un onglet resté ouvert ne contourne pas l'accord de l'agence.
  if ((await connectionApproval(database(), userId, workspaceId)).required) redirect(`/comptes/${workspaceId}/connecter`);
  if (formData.get('accord') !== 'oui') redirect(`/comptes/${workspaceId}/connecter?message=consentement-requis`);
  // X2-05 : la personne de l'agence confirme que ce profil personnel doit publier pour ce client.
  if ((await connectionHolder(database(), userId, workspaceId)).confirmHolder && formData.get('rattachement') !== 'oui') redirect(`/comptes/${workspaceId}/connecter?message=rattachement-requis`);
  const oauth = linkedinOAuth();
  if (oauth === null || tokenCipher() === null) redirect(`/comptes/${workspaceId}?message=connexion-non-configuree`);

  const state = randomBytes(24).toString('base64url');
  await setOAuthCookie({ state, workspaceId, aiLearning: formData.get('apprentissage') === 'oui', mode: 'profile' });
  redirect(oauth.authorizationUrl(state, connectionScopes(linkedinCommunityApi())));
}

/** Limite de comptes atteinte : la personne fait prévenir ceux qui peuvent la lever. */
export async function notifyLimitAction(workspaceId: string): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  let code: string;
  try {
    const told = await notifyConnectionLimit(database(), userId, workspaceId, new Date());
    const contact = await isManagedByAgency(database(), userId, workspaceId);
    code = told ? (contact ? 'agence-prevenue' : 'essai_comptes_prevenu') : contact ? 'limite-comptes-agence' : 'essai_comptes';
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  redirect(`/comptes/${workspaceId}/connecter?message=${code}`);
}

/** X2-03 : le contact demande à son agence d'ajouter son compte ; le propriétaire décide. */
export async function askAgencyAction(workspaceId: string): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  try {
    await requestConnectionApproval(database(), userId, workspaceId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  revalidatePath(`/comptes/${workspaceId}/connecter`);
  redirect(`/comptes/${workspaceId}/connecter?message=agence-prevenue`);
}

/** X2-03 : même demande pour une page d'entreprise, depuis la page des comptes. */
export async function askAgencyForPageAction(workspaceId: string): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  try {
    await requestConnectionApproval(database(), userId, workspaceId, new Date(), 'page');
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  revalidatePath(`/comptes/${workspaceId}`);
  redirect(`/comptes/${workspaceId}?message=agence-prevenue`);
}

/** X2-03 : réponse du propriétaire à une demande de nouveau compte. */
export async function decideConnectionAction(workspaceId: string, memberId: string, approved: boolean): Promise<void> {
  if (!UUID.test(workspaceId) || !UUID.test(memberId)) notFound();
  const userId = await requireUserId();
  let message = approved ? 'connexion-autorisee' : 'connexion-refusee';
  try {
    await decideConnectionRequest(database(), userId, workspaceId, memberId, approved, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else throw error;
  }
  revalidatePath(`/comptes/${workspaceId}`);
  redirect(`/comptes/${workspaceId}?message=${message}`);
}

/** X2-05 : l'agence invite son client à connecter lui-même son profil. */
export async function inviteHolderAction(workspaceId: string, back: 'comptes' | 'demarrage', form: FormData): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  const target = back === 'demarrage' ? `/demarrage/${workspaceId}?etape=comptes` : `/comptes/${workspaceId}`;
  let message = 'invitation-connexion';
  try {
    const now = new Date();
    const invited = await inviteToConnect(database(), userId, workspaceId, { email: String(form.get('email') ?? ''), fullName: String(form.get('nom') ?? ''), submission: submissionToken(form.get(SUBMIT_TOKEN_FIELD)) }, now);
    if (!invited.repeated) await sendInvitation(userId, workspaceId, invited.email, 'contributor', now, 'connecter');
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else if (error instanceof RefusedError) message = error.code;
    else throw error;
  }
  revalidatePath(`/comptes/${workspaceId}`);
  revalidatePath(`/demarrage/${workspaceId}`);
  redirect(`${target}${target.includes('?') ? '&' : '?'}message=${encodeURIComponent(message)}`);
}

/** Droit vérifié avant d'envoyer la personne chez LinkedIn, jamais après son autorisation. */
async function requireRight(workspaceId: string, check: (db: ReturnType<typeof database>, userId: string, workspaceId: string) => Promise<void>): Promise<void> {
  const userId = await requireUserId();
  try {
    await check(database(), userId, workspaceId);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) redirect(`/comptes/${workspaceId}?message=interdit`);
    throw error;
  }
}

async function setOAuthCookie(value: OAuthState): Promise<void> {
  (await cookies()).set(OAUTH_COOKIE, encodeOAuthState(value), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    // « lax » : le cookie accompagne le retour de LinkedIn, qui est une navigation de premier niveau.
    sameSite: 'lax',
    path: '/comptes/connecter',
    maxAge: 10 * 60,
  });
}

/** LNK-02 : connexion des pages d'entreprise administrées par la personne. */
export async function startPagesConnection(workspaceId: string): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  await requireRight(workspaceId, requireCanConnectPages);
  if (!linkedinCommunityApi()) redirect(`/comptes/${workspaceId}?message=pages-indisponibles`);
  // Une nouvelle page serait refusée au retour ; renouveler une page déjà là reste possible.
  const userId = await requireUserId();
  const hasPage = await asUser(database(), userId, (trx) => trx.selectFrom('social_accounts').select('id').where('workspace_id', '=', workspaceId).where('kind', '=', 'page').where('status', '<>', 'revoked').executeTakeFirst());
  // X2-03 : une page de plus sur la facture de l'agence se décide avant LinkedIn. Renouveler une
  // page déjà là reste possible ; une page nouvelle choisie au retour sera refusée sans accord.
  if (hasPage === undefined && (await connectionApproval(database(), userId, workspaceId, 'page')).required) redirect(`/comptes/${workspaceId}?message=accord_agence_requis`);
  const limit = await connectionLimit(database(), userId, workspaceId, new Date());
  if (limit !== null) {
    if (hasPage === undefined) redirect(`/comptes/${workspaceId}?message=${limit.canSubscribe ? limit.code : (await isManagedByAgency(database(), userId, workspaceId)) ? 'limite-comptes-agence' : 'limite-comptes'}`);
  }
  const oauth = linkedinOAuth();
  if (oauth === null || tokenCipher() === null) redirect(`/comptes/${workspaceId}?message=connexion-non-configuree`);
  const state = randomBytes(24).toString('base64url');
  await setOAuthCookie({ state, workspaceId, aiLearning: false, mode: 'pages' });
  redirect(oauth.authorizationUrl(state, connectionScopes(true)));
}

/** LNK-02 : pages cochées, ajoutées à l'espace. */
export async function confirmPagesAction(workspaceId: string, pendingId: string, formData: FormData): Promise<void> {
  if (!UUID.test(workspaceId) || !UUID.test(pendingId)) notFound();
  const userId = await requireUserId();
  const cipher = tokenCipher();
  if (cipher === null) redirect(`/comptes/${workspaceId}?message=connexion-non-configuree`);
  const urns = formData.getAll('pages').map(String);
  let message: string;
  try {
    const count = await confirmPageConnection(database(), cipher, { userId, workspaceId, pendingId, urns }, new Date());
    message = count > 1 ? 'pages-connectees' : 'page-connectee';
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else if (error instanceof RefusedError) {
      if (error.code === 'aucune_page_choisie') redirect(`/comptes/${workspaceId}/pages?attente=${pendingId}&message=aucune_page_choisie`);
      // Hors propriétaire, la consigne « choisissez une formule » serait inapplicable.
      const limit = ['essai_comptes', 'essai_termine', 'abonnement_termine'].includes(error.code) ? await connectionLimit(database(), userId, workspaceId, new Date()) : null;
      message = limit !== null && !limit.canSubscribe ? ((await isManagedByAgency(database(), userId, workspaceId)) ? 'limite-comptes-agence' : 'limite-comptes') : error.code;
    } else throw error;
  }
  // La barre de retour du démarrage est dans la mise en page : elle doit voir la page ajoutée.
  revalidatePath('/', 'layout');
  redirect(`/comptes/${workspaceId}?message=${message}`);
}

/** LNK-05 : déconnexion d'un compte. */
export async function disconnectAction(workspaceId: string, accountId: string): Promise<void> {
  if (!UUID.test(workspaceId) || !UUID.test(accountId)) notFound();
  const userId = await requireUserId();
  let message = 'compte-deconnecte';
  try {
    await disconnectAccount(database(), userId, accountId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else throw error;
  }
  redirect(`/comptes/${workspaceId}?message=${message}`);
}

/** VAL-11 : « Publier sans me demander », activé par le titulaire avec son accord explicite. */
export async function autoValidateAction(workspaceId: string, accountId: string, formData: FormData): Promise<void> {
  if (!UUID.test(workspaceId) || !UUID.test(accountId)) notFound();
  const userId = await requireUserId();
  const enabled = formData.get('actif') === 'oui';
  if (enabled && formData.get('accord') !== 'oui') redirect(`/comptes/${workspaceId}?message=accord-validation-auto`);
  const forwarded = (await headers()).get('x-forwarded-for')?.split(',')[0]?.trim();
  const ip = forwarded && /^[\d.:a-f]+$/i.test(forwarded) ? forwarded : undefined;
  let message = enabled ? 'validation-auto-activee' : 'validation-auto-desactivee';
  try {
    await setAutoValidate(database(), userId, accountId, enabled, new Date(), ip);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else throw error;
  }
  redirect(`/comptes/${workspaceId}?message=${message}`);
}

/** PUB-09 : mise en pause (le post validé est envoyé par e-mail au créneau) ou publication automatique. */
export async function publishModeAction(workspaceId: string, accountId: string, formData: FormData): Promise<void> {
  if (!UUID.test(workspaceId) || !UUID.test(accountId)) notFound();
  const userId = await requireUserId();
  const manual = formData.get('mode') === 'manual';
  let message = manual ? 'publication-manuelle' : 'publication-automatique';
  try {
    await setPublishMode(database(), userId, accountId, manual ? 'manual' : 'auto', new Date());
    if (manual && (await isManagedByAgency(database(), userId, workspaceId))) message = 'publication-manuelle-client';
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else throw error;
  }
  redirect(`/comptes/${workspaceId}?message=${message}`);
}

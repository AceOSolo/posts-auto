'use server';

import { randomBytes } from 'node:crypto';
import { asUser } from '@posts-auto/db';
import { connectionScopes } from '@posts-auto/linkedin';
import { ForbiddenError, NotFoundError, RefusedError, confirmPageConnection, connectionLimit, disconnectAccount, notifyConnectionLimit, profileConnectionLimit, requireCanConnectPages, requireCanConnectProfile, setAutoValidate, setPublishMode } from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { cookies, headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { database, linkedinCommunityApi, linkedinOAuth, tokenCipher } from '../../../server/context.ts';
import { OAUTH_COOKIE, type OAuthState, encodeOAuthState } from '../../../server/oauth-state.ts';
import { requireUserId } from '../../../server/session.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** LNK-01 : après le consentement (LNK-09), envoi vers LinkedIn. */
export async function startConnection(workspaceId: string, formData: FormData): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  await requireRight(workspaceId, requireCanConnectProfile);
  // Limite atteinte : on le dit avant LinkedIn, jamais au retour de l'autorisation (W2-05).
  if ((await profileConnectionLimit(database(), await requireUserId(), workspaceId, new Date())) !== null) redirect(`/comptes/${workspaceId}/connecter`);
  if (formData.get('accord') !== 'oui') redirect(`/comptes/${workspaceId}/connecter?message=consentement-requis`);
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
  let told: boolean;
  try {
    told = await notifyConnectionLimit(database(), userId, workspaceId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  redirect(`/comptes/${workspaceId}/connecter?message=${told ? 'essai_comptes_prevenu' : 'essai_comptes'}`);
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
  const limit = await connectionLimit(database(), userId, workspaceId, new Date());
  if (limit !== null) {
    const hasPage = await asUser(database(), userId, (trx) => trx.selectFrom('social_accounts').select('id').where('workspace_id', '=', workspaceId).where('kind', '=', 'page').executeTakeFirst());
    if (hasPage === undefined) redirect(`/comptes/${workspaceId}?message=${limit.canSubscribe ? limit.code : 'limite-comptes'}`);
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
      message = limit !== null && !limit.canSubscribe ? 'limite-comptes' : error.code;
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
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else throw error;
  }
  redirect(`/comptes/${workspaceId}?message=${message}`);
}

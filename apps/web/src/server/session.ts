/**
 * Session de la personne connectée (SEC-03) : jeton dans un cookie HttpOnly, empreinte en
 * base. En production, le préfixe « __Host- » garantit un cookie sécurisé, limité à ce domaine.
 */
import { safeReturnPath } from '@posts-auto/core';
import { type ActiveSession, mfaStatus, resolveSession } from '@posts-auto/services';
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { database } from './context.ts';

const PRODUCTION = process.env.NODE_ENV === 'production';
export const SESSION_COOKIE = PRODUCTION ? '__Host-session' : 'session';
/** Page demandée, posée par le proxy sur chaque requête de page. */
export const REQUEST_PATH_HEADER = 'x-rostra-chemin';

/** « ?retour=… » pour revenir exactement ici après la connexion (page interne uniquement). */
async function returnQuery(): Promise<URLSearchParams> {
  const query = new URLSearchParams();
  const back = safeReturnPath((await headers()).get(REQUEST_PATH_HEADER));
  if (back !== null && back !== '/') query.set('retour', back);
  return query;
}

const withQuery = (path: string, query: URLSearchParams) => (query.size > 0 ? `${path}?${query.toString()}` : path);

/** Connexion requise. Une session perdue en plein travail (action, ancien cookie) est expliquée. */
async function redirectToLogin(): Promise<never> {
  const query = await returnQuery();
  const interrupted = (await headers()).has('next-action') || (await cookies()).has(SESSION_COOKIE);
  if (interrupted) query.set('message', 'session-expiree');
  redirect(withQuery('/connexion', query));
}

export async function sessionToken(): Promise<string | undefined> {
  return (await cookies()).get(SESSION_COOKIE)?.value;
}

/** Session telle qu'elle est, second facteur en attente compris (pages de connexion). */
export async function currentSession(): Promise<ActiveSession | null> {
  const token = await sessionToken();
  if (token === undefined) return null;
  return resolveSession(database(), token, new Date());
}

/** Personne connectée ; null tant que le code de double authentification n'est pas saisi (SEC-04). */
export async function currentUserId(): Promise<string | null> {
  const session = await currentSession();
  return session === null || session.mfaPending ? null : session.userId;
}

/**
 * Page ou action réservée aux personnes connectées. SEC-04 : code à saisir après le lien ;
 * propriétaire ou administrateur sans double authentification après le délai : mise en place
 * d'abord. `mfaOverdueAllowed` : ce qui reste toujours ouvert, pour ne jamais enfermer un client
 * dehors (abonnement et paiement, Mon compte et export RGPD, annulation d'une suppression, mise
 * en place elle-même). La déconnexion ne passe pas par ici.
 */
export async function requireUserId(options: { readonly mfaOverdueAllowed?: boolean } = {}): Promise<string> {
  const session = await currentSession();
  if (session === null) return redirectToLogin();
  if (session.mfaPending) redirect(withQuery('/connexion/code', await returnQuery()));
  if (!options.mfaOverdueAllowed && (await mfaStatus(database(), session.userId, new Date())).overdue) redirect('/securite?message=mfa-obligatoire');
  return session.userId;
}

/**
 * Identité, double authentification, suppressions : réservées à la personne elle-même. Une
 * session ouverte par le support (ADM-02) sert à aider, jamais à effacer ni à changer un accès.
 */
export async function requirePersonalSession(back: string, options: { readonly mfaOverdueAllowed?: boolean } = {}): Promise<string> {
  const userId = await requireUserId(options);
  if ((await currentSession())?.supportAdminId != null) redirect(`${back}?message=interdit-support`);
  return userId;
}

export async function setSessionCookie(token: string, expiresAt: Date): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: PRODUCTION,
    sameSite: 'lax',
    path: '/',
    expires: expiresAt,
  });
}

export async function clearSessionCookie(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
}

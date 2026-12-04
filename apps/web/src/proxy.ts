/**
 * Avant chaque page :
 * - SEC-06 : politique de sécurité du contenu, avec un nonce propre à la requête, que Next.js
 *   pose sur ses scripts. Médias, exports et supervision gardent leurs propres en-têtes ;
 * - SIT-01 : à la racine, le site vitrine pour les visiteurs, « Mes posts » pour les personnes
 *   connectées. Sans cookie de session, « / » affiche /site (même adresse, pour le
 *   référencement) ; avec un cookie, l'application vérifie la session comme d'habitude.
 */
import { contentSecurityPolicy, isPageRoute } from '@posts-auto/core';
import { type NextRequest, NextResponse } from 'next/server';

/** Même nom que dans server/session.ts, qui ne peut pas être importé ici (accès à la base). */
const REQUEST_PATH_HEADER = 'x-rostra-chemin';

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (!isPageRoute(pathname)) {
    // Cet en-tête ne vient jamais du navigateur.
    if (!request.headers.has(REQUEST_PATH_HEADER)) return NextResponse.next();
    const cleaned = new Headers(request.headers);
    cleaned.delete(REQUEST_PATH_HEADER);
    return NextResponse.next({ request: { headers: cleaned } });
  }

  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const policy = contentSecurityPolicy(nonce, { development: process.env.NODE_ENV === 'development' });
  const headers = new Headers(request.headers);
  // Page demandée, pour y revenir exactement après la connexion.
  headers.set(REQUEST_PATH_HEADER, `${pathname}${search}`);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', policy);
  // Version anglaise : la langue du document est connue dès le rendu serveur.
  if (pathname === '/en') headers.set('x-rostra-lang', 'en');
  else headers.delete('x-rostra-lang');

  const hasSession = Boolean(request.cookies.get('session')?.value || request.cookies.get('__Host-session')?.value);
  let response: NextResponse;
  if (pathname === '/' && !hasSession) {
    // L'adresse de la page (paramètres du simulateur, message du formulaire) est conservée.
    const target = request.nextUrl.clone();
    target.pathname = '/site';
    response = NextResponse.rewrite(target, { request: { headers } });
  } else {
    response = NextResponse.next({ request: { headers } });
  }
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

export const config = { matcher: ['/((?!api/|_next/static|_next/image|favicon\\.ico|fonts/|marque/|icones/|sw\\.js).*)'] };

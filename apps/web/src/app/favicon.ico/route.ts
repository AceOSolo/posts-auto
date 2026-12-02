/** Les navigateurs demandent /favicon.ico d'office : renvoi vers l'icône du site. */
export function GET(request: Request) {
  return Response.redirect(new URL('/icon.svg', request.url), 308);
}

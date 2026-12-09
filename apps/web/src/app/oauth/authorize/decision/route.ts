/**
 * M17 : décision de la personne sur la page d'autorisation. La réponse est une courte page qui
 * renvoie vers l'assistant : la politique des formulaires (form-action) interdit à un envoi de
 * formulaire d'être redirigé vers une adresse qu'elle ne liste pas, et celle de l'assistant
 * n'est connue qu'à son enregistrement.
 */
import { AuthorizationPageError, AuthorizationRedirectError, OAuthError, checkAuthorizationRequest, issueAuthorizationCode, redirectWith } from '@posts-auto/services';
import { appUrl, database } from '../../../../server/context.ts';
import { currentSession } from '../../../../server/session.ts';

export const dynamic = 'force-dynamic';

const FIELDS = ['client_id', 'redirect_uri', 'response_type', 'state', 'code_challenge', 'code_challenge_method'] as const;

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#39;');

function page(title: string, body: string, target?: string): Response {
  const refresh = target === undefined ? '' : `<meta http-equiv="refresh" content="0;url=${escape(target)}">`;
  const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">${refresh}<title>${escape(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;line-height:1.5"><h1 style="font-size:1.4rem">${escape(title)}</h1><p>${body}</p></body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    },
  });
}

const back = (target: string, name: string) => page(`Retour vers ${name}`, `Si rien ne se passe, <a href="${escape(target)}">continuez vers ${escape(name)}</a>.`, target);

export async function POST(request: Request): Promise<Response> {
  // Le cookie de session est en SameSite=Lax ; l'origine est exigée en plus.
  if (request.headers.get('origin') !== new URL(appUrl()).origin) return new Response('Interdit', { status: 403 });
  const form = await request.formData().catch(() => null);
  if (form === null) return new Response('Requête invalide', { status: 400 });
  const params = Object.fromEntries(FIELDS.map((field) => [field, typeof form.get(field) === 'string' ? (form.get(field) as string) : undefined]));

  const session = await currentSession();
  if (session === null || session.mfaPending || session.supportAdminId != null) {
    const query = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => entry[1] !== undefined));
    return Response.redirect(`${appUrl()}/oauth/authorize?${query.toString()}`, 303);
  }

  try {
    const authorization = await checkAuthorizationRequest(database(), params);
    if (form.get('decision') !== 'autoriser') {
      return back(redirectWith(authorization, { error: 'access_denied', error_description: 'Accès refusé par la personne.' }, appUrl()), authorization.clientName);
    }
    const code = await issueAuthorizationCode(database(), session.userId, authorization, String(form.get('espace') ?? ''), new Date());
    return back(redirectWith(authorization, { code }, appUrl()), authorization.clientName);
  } catch (error) {
    if (error instanceof AuthorizationPageError) return page('Connexion impossible', escape(error.message));
    if (error instanceof AuthorizationRedirectError) return back(redirectWith(error.request, { error: error.error, error_description: error.message }, appUrl()), 'l’assistant');
    if (error instanceof OAuthError) return page('Connexion impossible', 'Cet espace ne vous est pas accessible. Revenez en arrière et choisissez-en un autre.');
    throw error;
  }
}

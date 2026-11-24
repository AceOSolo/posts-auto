/**
 * Retour de LinkedIn après autorisation (LNK-01). Vérifie l'état anti-falsification, puis
 * enregistre le compte sous l'identité de la personne connectée.
 */
import { timingSafeEqual } from 'node:crypto';
import { LinkedInError } from '@posts-auto/linkedin';
import { ForbiddenError, NotFoundError, RefusedError, connectProfile, connectionLimit, isManagedByAgency, notifyConnectionLimit, startPageConnection } from '@posts-auto/services';
import { cookies, headers } from 'next/headers';
import { appUrl, database, linkedinOAuth, linkedinPages, tokenCipher } from '../../../../server/context.ts';
import { OAUTH_COOKIE, decodeOAuthState } from '../../../../server/oauth-state.ts';
import { currentUserId } from '../../../../server/session.ts';

export const dynamic = 'force-dynamic';

function back(path: string, message: string): Response {
  return Response.redirect(`${appUrl()}${path}?message=${encodeURIComponent(message)}`, 303);
}

function sameState(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const jar = await cookies();
  const pending = decodeOAuthState(jar.get(OAUTH_COOKIE)?.value);
  jar.delete({ name: OAUTH_COOKIE, path: '/comptes/connecter' });

  const userId = await currentUserId();
  if (userId === null) return Response.redirect(`${appUrl()}/connexion`, 303);
  if (pending === null || !sameState(pending.state, params.get('state') ?? '')) return back('/', 'connexion-expiree');
  const accounts = `/comptes/${pending.workspaceId}`;
  // Annulation par la personne (user_cancelled_*), ou refus de LinkedIn (permission non accordée…).
  const refusal = params.get('error');
  if (refusal !== null) return back(accounts, refusal.startsWith('user_cancelled') ? 'connexion-annulee' : 'linkedin-erreur');

  const oauth = linkedinOAuth();
  const cipher = tokenCipher();
  const code = params.get('code');
  if (oauth === null || cipher === null) return back(accounts, 'connexion-non-configuree');
  if (!code) return back(accounts, 'connexion-annulee');

  const ip = (await headers()).get('x-forwarded-for')?.split(',')[0]?.trim();
  if (pending.mode === 'pages') {
    // LNK-02 : pages administrées listées, la personne coche celles à ajouter.
    try {
      const pendingId = await startPageConnection(database(), { oauth, pages: linkedinPages(), cipher }, { userId, workspaceId: pending.workspaceId, code }, new Date());
      return Response.redirect(`${appUrl()}/comptes/${pending.workspaceId}/pages?attente=${pendingId}`, 303);
    } catch (error) {
      if (error instanceof NotFoundError) return back('/', 'interdit');
      if (error instanceof ForbiddenError) return back(accounts, 'interdit');
      if (error instanceof RefusedError) return back(accounts, error.code);
      if (error instanceof LinkedInError) return back(accounts, 'linkedin-erreur');
      throw error;
    }
  }
  try {
    const result = await connectProfile(
      database(),
      { oauth, cipher },
      { userId, workspaceId: pending.workspaceId, code, aiLearning: pending.aiLearning, ...(ip && /^[\d.:a-f]+$/i.test(ip) ? { ip } : {}) },
      new Date(),
    );
    return back(accounts, result.reconnected ? 'compte-reconnecte' : 'compte-connecte');
  } catch (error) {
    if (error instanceof NotFoundError) return back('/', 'interdit');
    if (error instanceof ForbiddenError) return back(accounts, 'interdit');
    if (error instanceof RefusedError) {
      // Limite atteinte entre-temps : un collaborateur ne peut rien y faire, son administrateur est prévenu.
      const limit = ['essai_comptes', 'essai_termine', 'abonnement_termine'].includes(error.code) ? await connectionLimit(database(), userId, pending.workspaceId, new Date()) : null;
      if (limit !== null && !limit.canSubscribe) {
        const contact = await isManagedByAgency(database(), userId, pending.workspaceId);
        if (await notifyConnectionLimit(database(), userId, pending.workspaceId, new Date())) return back(`${accounts}/connecter`, contact ? 'agence-prevenue' : 'essai_comptes_prevenu');
        if (contact) return back(accounts, 'limite-comptes-agence');
      }
      // L'accord a été retiré ou consommé entre-temps : l'écran propose de le redemander.
      if (error.code === 'accord_agence_requis') return back(`${accounts}/connecter`, error.code);
      return back(accounts, error.code);
    }
    if (error instanceof LinkedInError) return back(accounts, 'linkedin-erreur');
    throw error;
  }
}

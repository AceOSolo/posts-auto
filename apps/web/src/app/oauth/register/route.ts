/** M17 : enregistrement dynamique d'un assistant (RFC 7591). Il ne donne accès à rien seul. */
import { OAuthError, registerClient } from '@posts-auto/services';
import { database } from '../../../server/context.ts';
import { json, oauthError, preflight } from '../../../server/mcp-http.ts';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  try {
    const text = await request.text();
    if (text.length > 20_000) throw new OAuthError('invalid_client_metadata', 'Requête trop grosse.');
    let metadata: unknown;
    try {
      metadata = JSON.parse(text);
    } catch {
      throw new OAuthError('invalid_client_metadata', 'JSON invalide.');
    }
    return json(await registerClient(database(), metadata, new Date()), 201);
  } catch (error) {
    return oauthError(error);
  }
}

export const OPTIONS = preflight;

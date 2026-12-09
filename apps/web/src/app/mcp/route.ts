/**
 * M17 : serveur MCP de Rostra (HTTP « streamable », sans état). Chaque POST porte un message
 * JSON-RPC et reçoit sa réponse en JSON. Sans jeton valide : 401, avec l'adresse des
 * métadonnées OAuth pour que l'assistant lance la connexion tout seul.
 */
import { authenticateAccessToken, handleMcpMessage } from '@posts-auto/services';
import { appUrl, database } from '../../server/context.ts';
import { CORS_HEADERS, json, preflight, resourceMetadataUrl } from '../../server/mcp-http.ts';

export const dynamic = 'force-dynamic';

const MAX_BODY = 200_000;

function unauthorized(description: string): Response {
  return json({ error: 'invalid_token', error_description: description }, 401, {
    'WWW-Authenticate': `Bearer realm="rostra", resource_metadata="${resourceMetadataUrl()}", scope="rostra"`,
  });
}

export async function POST(request: Request): Promise<Response> {
  const header = request.headers.get('authorization') ?? '';
  if (!header.toLowerCase().startsWith('bearer ')) return unauthorized('Connexion à Rostra requise.');
  const now = new Date();
  const principal = await authenticateAccessToken(database(), header.slice(7).trim(), now);
  if (principal === null) return unauthorized('Jeton invalide ou expiré.');

  const text = await request.text();
  if (text.length > MAX_BODY) return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message trop gros.' } }, 413);
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON invalide.' } }, 400);
  }
  try {
    const reply = await handleMcpMessage({ db: database(), principal, appUrl: appUrl(), now }, message);
    if (reply.status === 202) return new Response(null, { status: 202, headers: CORS_HEADERS });
    return json(reply.body, reply.status);
  } catch (error) {
    console.error('[mcp] erreur inattendue', error);
    const id = typeof message === 'object' && message !== null && 'id' in message ? (message as { id: unknown }).id : null;
    return json({ jsonrpc: '2.0', id: typeof id === 'string' || typeof id === 'number' ? id : null, error: { code: -32603, message: 'Erreur interne : réessayez dans un instant.' } });
  }
}

/** Pas de flux d'événements ouvert par le client : chaque réponse vient avec sa requête. */
export function GET(): Response {
  return new Response(null, { status: 405, headers: { ...CORS_HEADERS, Allow: 'POST, OPTIONS' } });
}

export function DELETE(): Response {
  return new Response(null, { status: 405, headers: { ...CORS_HEADERS, Allow: 'POST, OPTIONS' } });
}

export const OPTIONS = preflight;

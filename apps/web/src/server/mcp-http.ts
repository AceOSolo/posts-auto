/**
 * M17 : réponses HTTP communes du connecteur MCP et de son serveur d'autorisation OAuth.
 * Les assistants appellent ces adresses depuis leurs serveurs, et parfois depuis un navigateur
 * (inspecteurs MCP) : CORS ouvert, sans cookie, puisque tout passe par le jeton.
 */
import { type ClientCredentials, OAuthError } from '@posts-auto/services';
import { appUrl } from './context.ts';

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id',
  'Access-Control-Max-Age': '86400',
} as const;

export const mcpResourceUrl = () => `${appUrl()}/mcp`;
export const resourceMetadataUrl = () => `${appUrl()}/.well-known/oauth-protected-resource/mcp`;

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store', ...extra } });
}

export const preflight = () => new Response(null, { status: 204, headers: CORS_HEADERS });

/** Erreur OAuth : `{ error, error_description }`, 401 avec en-tête pour un client mal authentifié. */
export function oauthError(error: unknown): Response {
  if (error instanceof OAuthError) {
    const extra: Record<string, string> = error.status === 401 ? { 'WWW-Authenticate': 'Basic realm="rostra"' } : {};
    return json({ error: error.error, error_description: error.message }, error.status, extra);
  }
  throw error;
}

/** Corps d'une requête OAuth : formulaire (norme) ou JSON (tolérance). */
export async function readForm(request: Request): Promise<Record<string, string | undefined>> {
  const type = request.headers.get('content-type') ?? '';
  const text = await request.text();
  if (text.length > 20_000) throw new OAuthError('invalid_request', 'Requête trop grosse.');
  if (type.includes('application/json')) {
    try {
      const data = JSON.parse(text) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(data).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    } catch {
      throw new OAuthError('invalid_request', 'JSON invalide.');
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

/** Identifiants du client : en-tête Basic (client_secret_basic) ou corps (client_secret_post, none). */
export function clientCredentials(request: Request, form: Record<string, string | undefined>): ClientCredentials {
  const header = request.headers.get('authorization');
  if (header?.toLowerCase().startsWith('basic ')) {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator > 0) {
      return { clientId: decodeURIComponent(decoded.slice(0, separator)), clientSecret: decodeURIComponent(decoded.slice(separator + 1)) };
    }
  }
  return { clientId: form['client_id'], clientSecret: form['client_secret'] };
}

/** Métadonnées du serveur d'autorisation (RFC 8414). */
export function authorizationServerMetadata() {
  const base = appUrl();
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: ['rostra'],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${base}/aide/assistant-ia`,
  };
}

/** Métadonnées de la ressource protégée, le serveur MCP (RFC 9728). */
export function protectedResourceMetadata() {
  return {
    resource: mcpResourceUrl(),
    authorization_servers: [appUrl()],
    scopes_supported: ['rostra'],
    bearer_methods_supported: ['header'],
    resource_name: 'Rostra',
    resource_documentation: `${appUrl()}/aide/assistant-ia`,
  };
}

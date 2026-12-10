/**
 * M17 : autorisation OAuth 2.1 du connecteur MCP.
 *
 * - Un assistant (Claude, ChatGPT…) s'enregistre tout seul (RFC 7591), sans intervention de
 *   l'éditeur : il ne reçoit qu'un identifiant, qui ne donne accès à rien.
 * - Une personne connectée l'autorise sur un de ses espaces : un code à usage unique, de
 *   10 minutes, lié au défi PKCE (S256, seule méthode acceptée).
 * - Le code s'échange contre un jeton d'accès d'une heure et un jeton de renouvellement de
 *   30 jours, remplacés tous les deux à chaque renouvellement.
 *
 * Seules les empreintes sont gardées. L'assistant agit ensuite avec les droits de la personne,
 * dans cet espace seulement (voir tools.ts) ; l'autorisation se retire depuis « Mon compte ».
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { type Database, asSystem, asUser } from '@posts-auto/db';
import { workspaceRole } from '../access.ts';
import { hashToken } from '../auth/auth.ts';

export const MCP_CODE_TTL_MINUTES = 10;
export const MCP_ACCESS_TTL_MINUTES = 60;
export const MCP_REFRESH_TTL_DAYS = 30;
/** Durée de vie maximale d'une connexion d'assistant, renouvellements compris : ensuite, on reconnecte. */
export const MCP_GRANT_MAX_DAYS = 365;
/** Un ancien jeton présenté juste après son remplacement : double envoi, pas une fuite. */
const REFRESH_REUSE_GRACE_MS = 2 * 60_000;
/** Une écriture de « dernier usage » au plus toutes les 5 minutes. */
const LAST_USED_STEP_MS = 5 * 60_000;

export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'unauthorized_client'
  | 'unsupported_grant_type'
  | 'unsupported_response_type'
  | 'invalid_scope'
  | 'access_denied'
  | 'invalid_redirect_uri'
  | 'invalid_client_metadata';

/** Erreur au sens d'OAuth : `error` et `error_description` de la réponse. */
export class OAuthError extends Error {
  override readonly name = 'OAuthError';
  readonly error: OAuthErrorCode;
  readonly status: number;
  constructor(error: OAuthErrorCode, description: string, status = 400) {
    super(description);
    this.error = error;
    this.status = status;
  }
}

const token = (prefix: string, bytes = 32) => `${prefix}${randomBytes(bytes).toString('base64url')}`;

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

// --- Enregistrement des assistants (RFC 7591) ---

export type ClientAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';
const AUTH_METHODS: readonly ClientAuthMethod[] = ['none', 'client_secret_post', 'client_secret_basic'];
const FORBIDDEN_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ftp:', 'ws:', 'wss:']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Adresse de retour admise : https, http sur la machine même (applications de bureau, qui
 * écoutent sur un port local), ou schéma propre à une application (`cursor://…`). Jamais de
 * fragment. PKCE protège le code même si une application tierce l'interceptait.
 */
export function acceptableRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 500) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash !== '' || raw.includes('#') || url.username !== '' || url.password !== '') return false;
  if (url.protocol === 'https:') return url.hostname !== '';
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !FORBIDDEN_SCHEMES.has(url.protocol);
}

export interface ClientRegistration {
  readonly client_id: string;
  readonly client_secret?: string;
  readonly client_id_issued_at: number;
  readonly client_secret_expires_at?: 0;
  readonly client_name: string;
  readonly redirect_uris: readonly string[];
  readonly token_endpoint_auth_method: ClientAuthMethod;
  readonly grant_types: readonly string[];
  readonly response_types: readonly string[];
}

export async function registerClient(db: Database, metadata: unknown, now: Date): Promise<ClientRegistration> {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) throw new OAuthError('invalid_client_metadata', 'Corps JSON attendu.');
  const input = metadata as Record<string, unknown>;
  const uris = input['redirect_uris'];
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5) throw new OAuthError('invalid_redirect_uri', 'De 1 à 5 adresses de retour.');
  if (!uris.every(acceptableRedirectUri)) throw new OAuthError('invalid_redirect_uri', 'Adresse de retour refusée : https, ou http sur la machine même.');
  const method = (input['token_endpoint_auth_method'] ?? 'none') as ClientAuthMethod;
  if (!AUTH_METHODS.includes(method)) throw new OAuthError('invalid_client_metadata', 'Méthode d’authentification non prise en charge.');
  const grants = input['grant_types'];
  if (grants !== undefined && (!Array.isArray(grants) || grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token'))) {
    throw new OAuthError('invalid_client_metadata', 'Seuls authorization_code et refresh_token sont pris en charge.');
  }
  const responses = input['response_types'];
  if (responses !== undefined && (!Array.isArray(responses) || responses.some((r) => r !== 'code'))) throw new OAuthError('invalid_client_metadata', 'Seul le type de réponse « code » est pris en charge.');
  const rawName = typeof input['client_name'] === 'string' ? input['client_name'] : '';
  // Le nom est affiché sur la page d'autorisation : texte simple, sans caractère de contrôle.
  const name = rawName.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 100) || 'Assistant sans nom';
  const clientId = token('rc_', 16);
  const secret = method === 'none' ? undefined : token('rcs_');
  await asSystem(db, (trx) =>
    trx
      .insertInto('mcp_clients')
      .values({ id: clientId, name, redirect_uris: uris, secret_hash: secret === undefined ? null : hashToken(secret), auth_method: method, created_at: now })
      .execute(),
  );
  return {
    client_id: clientId,
    ...(secret === undefined ? {} : { client_secret: secret, client_secret_expires_at: 0 as const }),
    client_id_issued_at: Math.floor(now.getTime() / 1000),
    client_name: name,
    redirect_uris: uris,
    token_endpoint_auth_method: method,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  };
}

// --- Demande d'autorisation ---

export interface AuthorizationRequest {
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUri: string;
  readonly state: string | null;
  readonly codeChallenge: string;
}

/** Erreur à montrer sur la page : l'adresse de retour n'est pas sûre, on n'y renvoie pas. */
export class AuthorizationPageError extends Error {
  override readonly name = 'AuthorizationPageError';
}

/** Erreur à renvoyer à l'assistant, par son adresse de retour vérifiée. */
export class AuthorizationRedirectError extends OAuthError {
  readonly request: Pick<AuthorizationRequest, 'redirectUri' | 'state'>;
  constructor(error: OAuthErrorCode, description: string, request: Pick<AuthorizationRequest, 'redirectUri' | 'state'>) {
    super(error, description);
    this.request = request;
  }
}

/**
 * Vérifie les paramètres de /oauth/authorize. Client ou adresse de retour inconnus : erreur
 * affichée sur la page (AuthorizationPageError). Le reste : AuthorizationRedirectError,
 * à renvoyer à l'assistant par son adresse de retour.
 */
export async function checkAuthorizationRequest(db: Database, params: Readonly<Record<string, string | undefined>>): Promise<AuthorizationRequest> {
  const clientId = params['client_id'] ?? '';
  const client = /^rc_[A-Za-z0-9_-]{22}$/.test(clientId)
    ? await asSystem(db, (trx) => trx.selectFrom('mcp_clients').select(['id', 'name', 'redirect_uris']).where('id', '=', clientId).executeTakeFirst())
    : undefined;
  if (client === undefined) throw new AuthorizationPageError('Cet assistant n’est pas enregistré auprès de Rostra. Relancez la connexion depuis l’assistant.');
  const requested = params['redirect_uri'];
  // Une seule adresse enregistrée : elle peut être omise.
  const redirectUri = requested ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : undefined);
  if (redirectUri === undefined || !client.redirect_uris.includes(redirectUri)) throw new AuthorizationPageError('L’adresse de retour de l’assistant ne correspond pas à son enregistrement.');
  const state = params['state'] ?? null;
  if (state !== null && state.length > 500) throw new AuthorizationPageError('Paramètre « state » trop long.');
  const base = { clientId: client.id, clientName: client.name, redirectUri, state };
  if (params['response_type'] !== 'code') throw new AuthorizationRedirectError('unsupported_response_type', 'Seul response_type=code est pris en charge.', base);
  const challenge = params['code_challenge'] ?? '';
  if (params['code_challenge_method'] !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    throw new AuthorizationRedirectError('invalid_request', 'PKCE obligatoire, avec la méthode S256.', base);
  }
  return { ...base, codeChallenge: challenge };
}

/** Adresse de retour vers l'assistant, avec le code ou l'erreur. */
export function redirectWith(request: Pick<AuthorizationRequest, 'redirectUri' | 'state'>, values: Readonly<Record<string, string>>, issuer: string): string {
  const url = new URL(request.redirectUri);
  for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
  if (request.state !== null) url.searchParams.set('state', request.state);
  // RFC 9207 : l'assistant vérifie qu'il parle au bon serveur d'autorisation.
  url.searchParams.set('iss', issuer);
  return url.toString();
}

/** La personne autorise l'assistant sur un espace dont elle est membre : code à usage unique. */
export async function issueAuthorizationCode(db: Database, userId: string, request: AuthorizationRequest, workspaceId: string, now: Date): Promise<string> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workspaceId)) throw new OAuthError('access_denied', 'Espace inaccessible.', 403);
  const role = await asUser(db, userId, (trx) => workspaceRole(trx, userId, workspaceId));
  if (role === null) throw new OAuthError('access_denied', 'Espace inaccessible.', 403);
  const code = token('rmc_');
  await asSystem(db, (trx) =>
    trx
      .insertInto('mcp_codes')
      .values({
        code_hash: hashToken(code),
        client_id: request.clientId,
        user_id: userId,
        workspace_id: workspaceId,
        redirect_uri: request.redirectUri,
        code_challenge: request.codeChallenge,
        expires_at: new Date(now.getTime() + MCP_CODE_TTL_MINUTES * 60_000),
        created_at: now,
      })
      .execute(),
  );
  return code;
}

// --- Jetons ---

export interface ClientCredentials {
  readonly clientId: string | undefined;
  readonly clientSecret: string | undefined;
}

export interface TokenResponse {
  readonly access_token: string;
  readonly token_type: 'Bearer';
  readonly expires_in: number;
  readonly refresh_token: string;
  readonly scope: string;
}

export const MCP_SCOPE = 'rostra';

async function authenticateClient(db: Database, credentials: ClientCredentials): Promise<string> {
  const clientId = credentials.clientId ?? '';
  const client = /^rc_[A-Za-z0-9_-]{22}$/.test(clientId)
    ? await asSystem(db, (trx) => trx.selectFrom('mcp_clients').select(['id', 'secret_hash']).where('id', '=', clientId).executeTakeFirst())
    : undefined;
  if (client === undefined) throw new OAuthError('invalid_client', 'Assistant inconnu.', 401);
  if (client.secret_hash !== null && (credentials.clientSecret === undefined || !sameHash(client.secret_hash, hashToken(credentials.clientSecret)))) {
    throw new OAuthError('invalid_client', 'Secret de l’assistant invalide.', 401);
  }
  return client.id;
}

function newPair(now: Date) {
  const access = token('rma_');
  const refresh = token('rmr_');
  return {
    access,
    refresh,
    values: {
      access_hash: hashToken(access),
      access_expires_at: new Date(now.getTime() + MCP_ACCESS_TTL_MINUTES * 60_000),
      refresh_hash: hashToken(refresh),
      refresh_expires_at: new Date(now.getTime() + MCP_REFRESH_TTL_DAYS * 86_400_000),
    },
  };
}

const response = (pair: ReturnType<typeof newPair>): TokenResponse => ({
  access_token: pair.access,
  token_type: 'Bearer',
  expires_in: MCP_ACCESS_TTL_MINUTES * 60,
  refresh_token: pair.refresh,
  scope: MCP_SCOPE,
});

/** PKCE (RFC 7636) : le vérificateur, haché en SHA-256 et encodé en base64url, redonne le défi. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  return createHash('sha256').update(verifier, 'ascii').digest('base64url') === challenge;
}

export async function exchangeCode(
  db: Database,
  credentials: ClientCredentials,
  input: { readonly code: string | undefined; readonly redirectUri: string | undefined; readonly codeVerifier: string | undefined },
  now: Date,
): Promise<TokenResponse> {
  const clientId = await authenticateClient(db, credentials);
  if (input.code === undefined || input.codeVerifier === undefined) throw new OAuthError('invalid_request', 'code et code_verifier sont obligatoires.');
  const codeHash = hashToken(input.code);
  const outcome = await asSystem(db, async (trx) => {
    const code = await trx.selectFrom('mcp_codes').selectAll().where('code_hash', '=', codeHash).forUpdate().executeTakeFirst();
    if (code === undefined || code.client_id !== clientId) throw new OAuthError('invalid_grant', 'Code inconnu.');
    if (code.used_at !== null) {
      // Un code rejoué : les jetons qu'il a donnés sont retirés (RFC 6749, 4.1.2). Le retrait
      // est enregistré avant de répondre par une erreur, qui annulerait la transaction.
      await trx.updateTable('mcp_grants').set({ revoked_at: now }).where('client_id', '=', clientId).where('user_id', '=', code.user_id).where('created_at', '>=', code.created_at).where('revoked_at', 'is', null).execute();
      return 'replayed' as const;
    }
    if (code.expires_at.getTime() <= now.getTime()) throw new OAuthError('invalid_grant', 'Code expiré.');
    if (input.redirectUri !== undefined && input.redirectUri !== code.redirect_uri) throw new OAuthError('invalid_grant', 'Adresse de retour différente de celle de la demande.');
    if (!pkceMatches(input.codeVerifier ?? '', code.code_challenge)) throw new OAuthError('invalid_grant', 'Vérificateur PKCE invalide.');
    await trx.updateTable('mcp_codes').set({ used_at: now }).where('code_hash', '=', codeHash).execute();
    const pair = newPair(now);
    await trx.insertInto('mcp_grants').values({ client_id: clientId, user_id: code.user_id, workspace_id: code.workspace_id, ...pair.values, created_at: now }).execute();
    return response(pair);
  });
  if (outcome === 'replayed') throw new OAuthError('invalid_grant', 'Code déjà utilisé.');
  return outcome;
}

export async function refreshGrant(db: Database, credentials: ClientCredentials, refreshToken: string | undefined, now: Date): Promise<TokenResponse> {
  const clientId = await authenticateClient(db, credentials);
  if (refreshToken === undefined) throw new OAuthError('invalid_request', 'refresh_token est obligatoire.');
  const presented = hashToken(refreshToken);
  const outcome = await asSystem(db, async (trx) => {
    const grant = await trx
      .selectFrom('mcp_grants')
      .select(['id', 'client_id', 'refresh_expires_at', 'revoked_at', 'created_at'])
      .where('refresh_hash', '=', presented)
      .forUpdate()
      .executeTakeFirst();
    if (grant === undefined) {
      // Jeton déjà remplacé : quelqu'un d'autre a pu le copier. L'accès est retiré, sauf double
      // envoi dans la foulée du renouvellement. Le retrait est enregistré avant l'erreur.
      const reused = await trx.selectFrom('mcp_grants').select(['id', 'refreshed_at']).where('previous_refresh_hash', '=', presented).where('revoked_at', 'is', null).forUpdate().executeTakeFirst();
      if (reused !== undefined && (reused.refreshed_at === null || now.getTime() - reused.refreshed_at.getTime() > REFRESH_REUSE_GRACE_MS)) {
        await trx.updateTable('mcp_grants').set({ revoked_at: now }).where('id', '=', reused.id).execute();
      }
      return 'invalid' as const;
    }
    if (grant.client_id !== clientId || grant.revoked_at !== null || grant.refresh_expires_at.getTime() <= now.getTime()) return 'invalid' as const;
    const pair = newPair(now);
    const cap = grant.created_at.getTime() + MCP_GRANT_MAX_DAYS * 86_400_000;
    const values = { ...pair.values, refresh_expires_at: new Date(Math.min(pair.values.refresh_expires_at.getTime(), cap)), previous_refresh_hash: presented, refreshed_at: now };
    await trx.updateTable('mcp_grants').set(values).where('id', '=', grant.id).execute();
    return response(pair);
  });
  if (outcome === 'invalid') throw new OAuthError('invalid_grant', 'Jeton de renouvellement invalide ou expiré : reconnectez l’assistant.');
  return outcome;
}

export interface McpPrincipal {
  readonly grantId: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly clientName: string;
}

/** Jeton d'accès valide → la personne et l'espace ; sinon null (réponse 401). */
export async function authenticateAccessToken(db: Database, presented: string, now: Date): Promise<McpPrincipal | null> {
  if (!/^rma_[A-Za-z0-9_-]{43}$/.test(presented)) return null;
  return asSystem(db, async (trx) => {
    const row = await trx
      .selectFrom('mcp_grants as g')
      .innerJoin('mcp_clients as c', 'c.id', 'g.client_id')
      .innerJoin('workspaces as w', 'w.id', 'g.workspace_id')
      .innerJoin('organizations as o', 'o.id', 'w.org_id')
      .innerJoin('users as u', 'u.id', 'g.user_id')
      .select(['g.id', 'g.user_id', 'g.workspace_id', 'g.access_expires_at', 'g.last_used_at', 'c.name', 'w.status as workspace_status', 'o.status as org_status'])
      .where('g.access_hash', '=', hashToken(presented))
      .where('g.revoked_at', 'is', null)
      .executeTakeFirst();
    if (row === undefined || row.access_expires_at.getTime() <= now.getTime()) return null;
    if (row.workspace_status !== 'active' || row.org_status === 'closed') return null;
    if (row.last_used_at === null || now.getTime() - row.last_used_at.getTime() >= LAST_USED_STEP_MS) {
      await trx.updateTable('mcp_grants').set({ last_used_at: now }).where('id', '=', row.id).execute();
    }
    return { grantId: row.id, userId: row.user_id, workspaceId: row.workspace_id, clientName: row.name };
  });
}

// --- Mon compte : assistants connectés ---

export interface ConnectedAssistant {
  readonly id: string;
  readonly name: string;
  readonly workspaceName: string;
  readonly createdAt: Date;
  readonly lastUsedAt: Date | null;
}

export async function listConnectedAssistants(db: Database, userId: string, now: Date): Promise<ConnectedAssistant[]> {
  const rows = await asSystem(db, (trx) =>
    trx
      .selectFrom('mcp_grants as g')
      .innerJoin('mcp_clients as c', 'c.id', 'g.client_id')
      .innerJoin('workspaces as w', 'w.id', 'g.workspace_id')
      .select(['g.id', 'c.name', 'w.name as workspace_name', 'g.created_at', 'g.last_used_at'])
      .where('g.user_id', '=', userId)
      .where('g.revoked_at', 'is', null)
      .where('g.refresh_expires_at', '>', now)
      .orderBy('g.created_at', 'desc')
      .execute(),
  );
  return rows.map((row) => ({ id: row.id, name: row.name, workspaceName: row.workspace_name, createdAt: row.created_at, lastUsedAt: row.last_used_at }));
}

/** Retire l'accès d'un assistant : ses jetons cessent de fonctionner aussitôt. */
export async function revokeConnectedAssistant(db: Database, userId: string, grantId: string, now: Date): Promise<boolean> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(grantId)) return false;
  const result = await asSystem(db, (trx) =>
    trx.updateTable('mcp_grants').set({ revoked_at: now }).where('id', '=', grantId).where('user_id', '=', userId).where('revoked_at', 'is', null).executeTakeFirst(),
  );
  return result.numUpdatedRows > 0n;
}

/** Ménage quotidien : codes périmés, autorisations finies depuis 30 jours, assistants jamais autorisés. */
export async function purgeMcpAuthorizations(db: Database, now: Date): Promise<void> {
  const monthAgo = new Date(now.getTime() - 30 * 86_400_000);
  await asSystem(db, async (trx) => {
    await trx.deleteFrom('mcp_codes').where('expires_at', '<', now).execute();
    await trx
      .deleteFrom('mcp_grants')
      .where((eb) => eb.or([eb('revoked_at', '<', monthAgo), eb('refresh_expires_at', '<', monthAgo)]))
      .execute();
    await trx
      .deleteFrom('mcp_clients')
      .where('created_at', '<', monthAgo)
      .where((eb) => eb.not(eb.exists(eb.selectFrom('mcp_grants as g').select('g.id').whereRef('g.client_id', '=', 'mcp_clients.id'))))
      .execute();
  });
}

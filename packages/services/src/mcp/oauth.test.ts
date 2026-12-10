import { createHash } from 'node:crypto';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { revokeAllSessions } from '../auth/auth.ts';
import {
  AuthorizationPageError,
  AuthorizationRedirectError,
  type AuthorizationRequest,
  acceptableRedirectUri,
  authenticateAccessToken,
  checkAuthorizationRequest,
  exchangeCode,
  issueAuthorizationCode,
  listConnectedAssistants,
  pkceMatches,
  purgeMcpAuthorizations,
  redirectWith,
  refreshGrant,
  registerClient,
  revokeConnectedAssistant,
} from './oauth.ts';

let db: Database;
let workspaceId: string;
let otherWorkspace: string;
let user: string;
const NOW = new Date('2026-12-09T10:00:00Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'v'.repeat(20) + '-._~0123456789abcdefghijklmnop';
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

beforeAll(async () => {
  db = await openTestDatabase();
  workspaceId = (await createOrganization(db)).workspaceIds[0] as string;
  otherWorkspace = (await createOrganization(db)).workspaceIds[0] as string;
  user = await createUser(db, 'mcp');
  await addMember(db, workspaceId, user, 'contributor');
});
afterAll(() => closeTestDatabase(db));

async function newClient(method: 'none' | 'client_secret_post' = 'none') {
  return registerClient(db, { client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: method }, NOW);
}

async function authorized(clientId: string): Promise<AuthorizationRequest> {
  return checkAuthorizationRequest(db, { client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 'etat-1' });
}

async function tokensFor(clientId: string) {
  const code = await issueAuthorizationCode(db, user, await authorized(clientId), workspaceId, NOW);
  return exchangeCode(db, { clientId, clientSecret: undefined }, { code, redirectUri: REDIRECT, codeVerifier: VERIFIER }, NOW);
}

describe('adresses de retour', () => {
  it.each([REDIRECT, 'http://localhost:6274/oauth/callback', 'http://127.0.0.1:33418/', 'cursor://anysphere.cursor-retrieval/oauth/callback'])('accepte %s', (uri) => expect(acceptableRedirectUri(uri)).toBe(true));
  it.each(['http://exemple.fr/retour', 'https://claude.ai/retour#x', 'javascript:alert(1)', 'data:text/html,x', 'https://user:pw@exemple.fr/', 'pas une adresse', ''])('refuse %s', (uri) => expect(acceptableRedirectUri(uri)).toBe(false));
});

describe('enregistrement d’un assistant (RFC 7591)', () => {
  it('donne un identifiant, sans secret pour un client public, et nettoie le nom affiché', async () => {
    const client = await registerClient(db, { client_name: '  <b>Claude</b>\u0007 ', redirect_uris: [REDIRECT] }, NOW);
    expect(client.client_id).toMatch(/^rc_[A-Za-z0-9_-]{22}$/);
    expect(client).not.toHaveProperty('client_secret');
    expect(client.client_name).toBe('bClaude/b');
    expect(client.token_endpoint_auth_method).toBe('none');
  });

  it('donne un secret à un client confidentiel, dont seule l’empreinte est gardée', async () => {
    const client = await newClient('client_secret_post');
    expect(client.client_secret).toMatch(/^rcs_/);
    const row = await asSystem(db, (trx) => trx.selectFrom('mcp_clients').select('secret_hash').where('id', '=', client.client_id).executeTakeFirstOrThrow());
    expect(row.secret_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuse les métadonnées invalides', async () => {
    await expect(registerClient(db, null, NOW)).rejects.toMatchObject({ error: 'invalid_client_metadata' });
    await expect(registerClient(db, { redirect_uris: [] }, NOW)).rejects.toMatchObject({ error: 'invalid_redirect_uri' });
    await expect(registerClient(db, { redirect_uris: ['http://exemple.fr/cb'] }, NOW)).rejects.toMatchObject({ error: 'invalid_redirect_uri' });
    await expect(registerClient(db, { redirect_uris: Array(6).fill(REDIRECT) }, NOW)).rejects.toMatchObject({ error: 'invalid_redirect_uri' });
    await expect(registerClient(db, { redirect_uris: [REDIRECT], grant_types: ['client_credentials'] }, NOW)).rejects.toMatchObject({ error: 'invalid_client_metadata' });
    await expect(registerClient(db, { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'private_key_jwt' }, NOW)).rejects.toMatchObject({ error: 'invalid_client_metadata' });
  });
});

describe('demande d’autorisation', () => {
  it('client inconnu ou adresse de retour différente : erreur affichée, jamais de renvoi', async () => {
    const client = await newClient();
    await expect(checkAuthorizationRequest(db, { client_id: 'rc_inconnu', redirect_uri: REDIRECT })).rejects.toBeInstanceOf(AuthorizationPageError);
    await expect(checkAuthorizationRequest(db, { client_id: client.client_id, redirect_uri: 'https://pirate.example/cb', response_type: 'code' })).rejects.toBeInstanceOf(AuthorizationPageError);
  });

  it('sans PKCE S256 : erreur renvoyée à l’assistant par son adresse de retour', async () => {
    const client = await newClient();
    const attempt = checkAuthorizationRequest(db, { client_id: client.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'plain', state: 's' });
    await expect(attempt).rejects.toBeInstanceOf(AuthorizationRedirectError);
    await expect(attempt).rejects.toMatchObject({ error: 'invalid_request', request: { redirectUri: REDIRECT, state: 's' } });
    await expect(checkAuthorizationRequest(db, { client_id: client.client_id, response_type: 'token' })).rejects.toMatchObject({ error: 'unsupported_response_type' });
  });

  it('adresse de retour omise : celle de l’enregistrement, si elle est unique', async () => {
    const client = await newClient();
    const request = await checkAuthorizationRequest(db, { client_id: client.client_id, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256' });
    expect(request).toMatchObject({ redirectUri: REDIRECT, state: null, clientName: 'Claude' });
  });

  it('le retour porte le code, l’état et l’émetteur', () => {
    const url = new URL(redirectWith({ redirectUri: `${REDIRECT}?x=1`, state: 'abc' }, { code: 'rmc_1' }, 'https://rostra.pro'));
    expect(Object.fromEntries(url.searchParams)).toEqual({ x: '1', code: 'rmc_1', state: 'abc', iss: 'https://rostra.pro' });
  });

  it('un espace dont la personne n’est pas membre est refusé', async () => {
    const client = await newClient();
    await expect(issueAuthorizationCode(db, user, await authorized(client.client_id), otherWorkspace, NOW)).rejects.toMatchObject({ error: 'access_denied' });
  });
});

describe('échange du code et jetons', () => {
  it('PKCE : seul le bon vérificateur passe', () => {
    expect(pkceMatches(VERIFIER, CHALLENGE)).toBe(true);
    expect(pkceMatches(`${VERIFIER}x`, CHALLENGE)).toBe(false);
    expect(pkceMatches('court', CHALLENGE)).toBe(false);
  });

  it('code échangé une fois contre des jetons qui donnent la personne et l’espace', async () => {
    const client = await newClient();
    const tokens = await tokensFor(client.client_id);
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'rostra' });
    expect(tokens.access_token).toMatch(/^rma_/);
    expect(await authenticateAccessToken(db, tokens.access_token, later(5))).toMatchObject({ userId: user, workspaceId, clientName: 'Claude' });
    expect(await authenticateAccessToken(db, tokens.access_token, later(61))).toBeNull();
    expect(await authenticateAccessToken(db, 'rma_faux', NOW)).toBeNull();
  });

  it('mauvais vérificateur, autre assistant, code expiré : refusés', async () => {
    const client = await newClient();
    const other = await newClient();
    const request = await authorized(client.client_id);
    const code = await issueAuthorizationCode(db, user, request, workspaceId, NOW);
    await expect(exchangeCode(db, { clientId: client.client_id, clientSecret: undefined }, { code, redirectUri: REDIRECT, codeVerifier: 'x'.repeat(43) }, NOW)).rejects.toMatchObject({ error: 'invalid_grant' });
    await expect(exchangeCode(db, { clientId: other.client_id, clientSecret: undefined }, { code, redirectUri: REDIRECT, codeVerifier: VERIFIER }, NOW)).rejects.toMatchObject({ error: 'invalid_grant' });
    await expect(exchangeCode(db, { clientId: client.client_id, clientSecret: undefined }, { code, redirectUri: 'https://claude.ai/autre', codeVerifier: VERIFIER }, NOW)).rejects.toMatchObject({ error: 'invalid_grant' });
    await expect(exchangeCode(db, { clientId: client.client_id, clientSecret: undefined }, { code, redirectUri: REDIRECT, codeVerifier: VERIFIER }, later(11))).rejects.toMatchObject({ error: 'invalid_grant' });
    await expect(exchangeCode(db, { clientId: 'rc_inconnu', clientSecret: undefined }, { code, redirectUri: REDIRECT, codeVerifier: VERIFIER }, NOW)).rejects.toMatchObject({ error: 'invalid_client', status: 401 });
  });

  it('un code rejoué est refusé et retire les jetons qu’il avait donnés', async () => {
    const client = await newClient();
    const code = await issueAuthorizationCode(db, user, await authorized(client.client_id), workspaceId, NOW);
    const credentials = { clientId: client.client_id, clientSecret: undefined };
    const tokens = await exchangeCode(db, credentials, { code, redirectUri: REDIRECT, codeVerifier: VERIFIER }, NOW);
    await expect(exchangeCode(db, credentials, { code, redirectUri: REDIRECT, codeVerifier: VERIFIER }, later(1))).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await authenticateAccessToken(db, tokens.access_token, later(2))).toBeNull();
  });

  it('client confidentiel : le secret est exigé', async () => {
    const client = await newClient('client_secret_post');
    const code = await issueAuthorizationCode(db, user, await authorized(client.client_id), workspaceId, NOW);
    const input = { code, redirectUri: REDIRECT, codeVerifier: VERIFIER };
    await expect(exchangeCode(db, { clientId: client.client_id, clientSecret: undefined }, input, NOW)).rejects.toMatchObject({ error: 'invalid_client' });
    await expect(exchangeCode(db, { clientId: client.client_id, clientSecret: 'rcs_faux' }, input, NOW)).rejects.toMatchObject({ error: 'invalid_client' });
    await expect(exchangeCode(db, { clientId: client.client_id, clientSecret: client.client_secret }, input, NOW)).resolves.toMatchObject({ token_type: 'Bearer' });
  });

  it('renouvellement : nouveaux jetons, les anciens ne servent plus', async () => {
    const client = await newClient();
    const credentials = { clientId: client.client_id, clientSecret: undefined };
    const first = await tokensFor(client.client_id);
    const second = await refreshGrant(db, credentials, first.refresh_token, later(50));
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(await authenticateAccessToken(db, first.access_token, later(51))).toBeNull();
    expect(await authenticateAccessToken(db, second.access_token, later(51))).not.toBeNull();
    await expect(refreshGrant(db, credentials, first.refresh_token, later(52))).rejects.toMatchObject({ error: 'invalid_grant' });
    await expect(refreshGrant(db, credentials, second.refresh_token, later(50 + 31 * 24 * 60))).rejects.toMatchObject({ error: 'invalid_grant' });
  });

  it('un ancien jeton de renouvellement qui revient retire l’accès ; un double envoi immédiat, non', async () => {
    const client = await newClient();
    const credentials = { clientId: client.client_id, clientSecret: undefined };
    const first = await tokensFor(client.client_id);
    const second = await refreshGrant(db, credentials, first.refresh_token, later(50));
    // Double envoi dans la minute : refusé, sans conséquence.
    await expect(refreshGrant(db, credentials, first.refresh_token, later(51))).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await authenticateAccessToken(db, second.access_token, later(51))).not.toBeNull();
    // Le même ancien jeton une heure plus tard : fuite probable, l'assistant est déconnecté.
    await expect(refreshGrant(db, credentials, first.refresh_token, later(110))).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await authenticateAccessToken(db, second.access_token, later(111))).toBeNull();
    await expect(refreshGrant(db, credentials, second.refresh_token, later(112))).rejects.toMatchObject({ error: 'invalid_grant' });
  });

  it('une connexion ne se renouvelle pas au-delà d’un an', async () => {
    const client = await newClient();
    const credentials = { clientId: client.client_id, clientSecret: undefined };
    let tokens = await tokensFor(client.client_id);
    const day = 24 * 60;
    for (let d = 25; d < 365; d += 25) tokens = await refreshGrant(db, credentials, tokens.refresh_token, later(d * day));
    const grant = await asSystem(db, (trx) => trx.selectFrom('mcp_grants').select('refresh_expires_at').where('client_id', '=', client.client_id).executeTakeFirstOrThrow());
    expect(grant.refresh_expires_at.getTime()).toBe(NOW.getTime() + 365 * 86_400_000);
  });

  it('espace en pause : le jeton ne sert plus', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    await addMember(db, ws, user, 'editor');
    const client = await newClient();
    const code = await issueAuthorizationCode(db, user, await authorized(client.client_id), ws, NOW);
    const tokens = await exchangeCode(db, { clientId: client.client_id, clientSecret: undefined }, { code, redirectUri: REDIRECT, codeVerifier: VERIFIER }, NOW);
    expect(await authenticateAccessToken(db, tokens.access_token, NOW)).not.toBeNull();
    await asSystem(db, (trx) => trx.updateTable('workspaces').set({ status: 'paused' }).where('id', '=', ws).execute());
    expect(await authenticateAccessToken(db, tokens.access_token, NOW)).toBeNull();
  });
});

describe('assistants connectés (Mon compte)', () => {
  it('liste les accès de la personne et les retire aussitôt', async () => {
    const person = await createUser(db, 'mcp-liste');
    await addMember(db, workspaceId, person, 'editor');
    const client = await newClient();
    const code = await issueAuthorizationCode(db, person, await authorized(client.client_id), workspaceId, NOW);
    const tokens = await exchangeCode(db, { clientId: client.client_id, clientSecret: undefined }, { code, redirectUri: REDIRECT, codeVerifier: VERIFIER }, NOW);
    const [assistant] = await listConnectedAssistants(db, person, NOW);
    expect(assistant).toMatchObject({ name: 'Claude', lastUsedAt: null });
    expect(await revokeConnectedAssistant(db, user, assistant?.id as string, NOW)).toBe(false); // pas le sien
    expect(await revokeConnectedAssistant(db, person, assistant?.id as string, NOW)).toBe(true);
    expect(await authenticateAccessToken(db, tokens.access_token, NOW)).toBeNull();
    expect(await listConnectedAssistants(db, person, NOW)).toEqual([]);
  });

  it('le ménage retire codes périmés, accès finis et assistants jamais autorisés', async () => {
    const idle = await registerClient(db, { client_name: 'Oublié', redirect_uris: [REDIRECT] }, new Date('2026-10-01T00:00:00Z'));
    const client = await newClient();
    await issueAuthorizationCode(db, user, await authorized(client.client_id), workspaceId, NOW);
    await purgeMcpAuthorizations(db, later(20));
    const left = await asSystem(db, async (trx) => ({
      idle: await trx.selectFrom('mcp_clients').select('id').where('id', '=', idle.client_id).executeTakeFirst(),
      codes: await trx.selectFrom('mcp_codes').select('code_hash').where('client_id', '=', client.client_id).execute(),
    }));
    expect(left.idle).toBeUndefined();
    expect(left.codes).toEqual([]);
  });
});

describe('déconnecter tous les appareils', () => {
  it('coupe aussi les assistants connectés', async () => {
    const client = await newClient();
    const tokens = await tokensFor(client.client_id);
    expect(await authenticateAccessToken(db, tokens.access_token, later(1))).not.toBeNull();
    await revokeAllSessions(db, user, later(2));
    expect(await authenticateAccessToken(db, tokens.access_token, later(3))).toBeNull();
    await expect(refreshGrant(db, { clientId: client.client_id, clientSecret: undefined }, tokens.refresh_token, later(3))).rejects.toMatchObject({ error: 'invalid_grant' });
  });
});

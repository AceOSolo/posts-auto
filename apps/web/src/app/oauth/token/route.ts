/** M17 : échange du code (PKCE) et renouvellement des jetons. */
import { OAuthError, exchangeCode, refreshGrant } from '@posts-auto/services';
import { database } from '../../../server/context.ts';
import { clientCredentials, json, oauthError, preflight, readForm } from '../../../server/mcp-http.ts';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  try {
    const form = await readForm(request);
    const credentials = clientCredentials(request, form);
    const now = new Date();
    switch (form['grant_type']) {
      case 'authorization_code':
        return json(await exchangeCode(database(), credentials, { code: form['code'], redirectUri: form['redirect_uri'], codeVerifier: form['code_verifier'] }, now));
      case 'refresh_token':
        return json(await refreshGrant(database(), credentials, form['refresh_token'], now));
      default:
        throw new OAuthError('unsupported_grant_type', 'grant_type : authorization_code ou refresh_token.');
    }
  } catch (error) {
    return oauthError(error);
  }
}

export const OPTIONS = preflight;

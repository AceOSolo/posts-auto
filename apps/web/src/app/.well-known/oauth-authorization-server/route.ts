/** M17 : métadonnées du serveur d'autorisation OAuth (RFC 8414). */
import { authorizationServerMetadata, json, preflight } from '../../../server/mcp-http.ts';

export const dynamic = 'force-dynamic';
export const GET = () => json(authorizationServerMetadata());
export const OPTIONS = preflight;

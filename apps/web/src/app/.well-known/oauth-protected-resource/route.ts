/** M17 : métadonnées de la ressource protégée (RFC 9728), le serveur MCP. */
import { json, preflight, protectedResourceMetadata } from '../../../server/mcp-http.ts';

export const dynamic = 'force-dynamic';
export const GET = () => json(protectedResourceMetadata());
export const OPTIONS = preflight;

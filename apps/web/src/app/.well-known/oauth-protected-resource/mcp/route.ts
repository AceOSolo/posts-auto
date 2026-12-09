/** M17 : même document, à l'adresse dérivée de celle du serveur MCP (RFC 9728, section 3.1). */
import { json, preflight, protectedResourceMetadata } from '../../../../server/mcp-http.ts';

export const dynamic = 'force-dynamic';
export const GET = () => json(protectedResourceMetadata());
export const OPTIONS = preflight;

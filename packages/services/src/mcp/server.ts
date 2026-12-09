/**
 * M17 : serveur MCP en HTTP « streamable », sans état : chaque requête POST porte un message
 * JSON-RPC et reçoit sa réponse en JSON. Pas de flux d'événements ni de session côté serveur :
 * le jeton d'accès suffit à tout retrouver.
 */
import { MCP_TOOLS, type ToolContext, type ToolResult, callTool, isKnownTool } from './tools.ts';

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

export const MCP_SERVER_INFO = { name: 'rostra', title: 'Rostra', version: '1.0.0' } as const;

const INSTRUCTIONS = [
  'Rostra prépare les posts LinkedIn d’une équipe : il les rédige, chaque titulaire les valide, puis Rostra les publie au bon créneau.',
  'Pour un post sur un compte précis, appelez d’abord lister_comptes pour trouver son identifiant, puis demander_un_post avec un sujet riche en faits.',
  'Rien n’est publié sans la validation du titulaire dans Rostra : dites-le à l’utilisateur, et ne prétendez jamais qu’un post est publié ou validé.',
].join(' ');

type JsonRpcId = string | number;

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

/** Réponse HTTP : 202 sans corps pour une notification, 200 avec la réponse sinon. */
export type McpReply = { readonly status: 202 } | { readonly status: 200 | 400; readonly body: JsonRpcResponse };

const error = (id: JsonRpcId | null, code: number, message: string, status: 200 | 400 = 200): McpReply => ({ status, body: { jsonrpc: '2.0', id, error: { code, message } } });
const result = (id: JsonRpcId, value: unknown): McpReply => ({ status: 200, body: { jsonrpc: '2.0', id, result: value } });

export async function handleMcpMessage(ctx: ToolContext, message: unknown): Promise<McpReply> {
  if (Array.isArray(message)) return error(null, -32600, 'Les lots de messages ne sont pas pris en charge.', 400);
  if (typeof message !== 'object' || message === null) return error(null, -32600, 'Message JSON-RPC attendu.', 400);
  const { jsonrpc, id, method, params } = message as Record<string, unknown>;
  const validId = typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
  if (jsonrpc !== '2.0' || typeof method !== 'string' || (id !== undefined && !validId)) return error(validId ? (id as JsonRpcId) : null, -32600, 'Message JSON-RPC invalide.', 400);
  // Notification (initialized, annulation…) ou réponse du client : rien à répondre.
  if (id === undefined) return { status: 202 };
  const rpcId = id as JsonRpcId;
  const args = (typeof params === 'object' && params !== null ? params : {}) as Record<string, unknown>;

  switch (method) {
    case 'initialize': {
      const requested = args['protocolVersion'];
      const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly unknown[]).includes(requested) ? (requested as string) : DEFAULT_PROTOCOL_VERSION;
      return result(rpcId, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: MCP_SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case 'ping':
      return result(rpcId, {});
    case 'tools/list':
      return result(rpcId, { tools: MCP_TOOLS });
    case 'tools/call': {
      const name = args['name'];
      if (typeof name !== 'string' || !isKnownTool(name)) return error(rpcId, -32602, `Outil inconnu : ${String(name)}.`);
      const outcome: ToolResult = await callTool(ctx, name, args['arguments']);
      return result(rpcId, outcome);
    }
    default:
      return error(rpcId, -32601, `Méthode non prise en charge : ${method}.`);
  }
}

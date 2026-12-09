import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { McpPrincipal } from './oauth.ts';
import { handleMcpMessage } from './server.ts';
import type { ToolContext } from './tools.ts';

let db: Database;
let workspaceId: string;
let jp: string;
let page: string;
let foreign: string;
let contributor: string;
let viewer: string;
const NOW = new Date('2026-12-09T09:00:00Z');
const APP = 'https://rostra.pro';

const context = (userId: string, ws = workspaceId): ToolContext => ({
  db,
  appUrl: APP,
  now: NOW,
  principal: { grantId: '00000000-0000-0000-0000-000000000000', userId, workspaceId: ws, clientName: 'Claude' } satisfies McpPrincipal,
});

let rpcId = 0;
async function call(userId: string, name: string, args?: unknown) {
  rpcId += 1;
  const reply = await handleMcpMessage(context(userId), { jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: args } });
  if (reply.status === 202) throw new Error('réponse attendue');
  return reply.body.result as { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
}

beforeAll(async () => {
  db = await openTestDatabase();
  workspaceId = (await createOrganization(db)).workspaceIds[0] as string;
  const other = (await createOrganization(db)).workspaceIds[0] as string;
  contributor = await createUser(db, 'mcp-contributeur');
  viewer = await createUser(db, 'mcp-lecteur');
  await addMember(db, workspaceId, contributor, 'contributor');
  await addMember(db, workspaceId, viewer, 'viewer');
  jp = await createAccount(db, workspaceId, { display_name: 'Jean-Pierre Martin', holder_user_id: contributor });
  page = await createAccount(db, workspaceId, { display_name: 'Secutop', kind: 'page' });
  foreign = await createAccount(db, other, { display_name: 'Autre client' });
  await createPost(db, workspaceId, jp, { scheduled_at: new Date('2026-12-10T11:00:00Z'), status: 'a_valider', body: 'Le document unique, ce n’est pas un classeur.' });
  await createPost(db, other, foreign, { scheduled_at: new Date('2026-12-10T11:00:00Z'), status: 'a_valider', body: 'Secret d’un autre client' });
});
afterAll(() => closeTestDatabase(db));

describe('protocole MCP', () => {
  it('initialize : version demandée si connue, outils seulement, consignes', async () => {
    const reply = await handleMcpMessage(context(contributor), { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    expect(reply).toMatchObject({ status: 200, body: { id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rostra' } } } });
    const unknown = await handleMcpMessage(context(contributor), { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    expect(unknown).toMatchObject({ body: { result: { protocolVersion: '2025-06-18' } } });
  });

  it('notification : 202 sans corps ; lot, message invalide ou méthode inconnue : erreur JSON-RPC', async () => {
    expect(await handleMcpMessage(context(contributor), { jsonrpc: '2.0', method: 'notifications/initialized' })).toEqual({ status: 202 });
    expect(await handleMcpMessage(context(contributor), [{ jsonrpc: '2.0', id: 1, method: 'ping' }])).toMatchObject({ status: 400, body: { error: { code: -32600 } } });
    expect(await handleMcpMessage(context(contributor), { id: 1, method: 'ping' })).toMatchObject({ status: 400, body: { error: { code: -32600 } } });
    expect(await handleMcpMessage(context(contributor), { jsonrpc: '2.0', id: 3, method: 'resources/list' })).toMatchObject({ status: 200, body: { id: 3, error: { code: -32601 } } });
    expect(await handleMcpMessage(context(contributor), { jsonrpc: '2.0', id: 4, method: 'ping' })).toMatchObject({ body: { id: 4, result: {} } });
  });

  it('tools/list : cinq outils, aucun pour valider ou publier', async () => {
    const reply = await handleMcpMessage(context(contributor), { jsonrpc: '2.0', id: 5, method: 'tools/list' });
    const tools = (reply as { body: { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } } }).body.result.tools;
    expect(tools.map((t) => t.name)).toEqual(['lister_comptes', 'lister_posts', 'demander_un_post', 'proposer_une_idee', 'suivre_mes_demandes']);
    expect(tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name)).toEqual(['demander_un_post', 'proposer_une_idee']);
    expect(tools.some((t) => /valid|publi/.test(t.name))).toBe(false);
  });

  it('outil inconnu : erreur -32602', async () => {
    const reply = await handleMcpMessage(context(contributor), { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'publier_le_post' } });
    expect(reply).toMatchObject({ body: { error: { code: -32602 } } });
  });
});

describe('outils, avec les droits de la personne', () => {
  it('lister_comptes : les comptes de l’espace seulement, avec leur titulaire', async () => {
    const result = await call(contributor, 'lister_comptes');
    const ids = (result.structuredContent?.['comptes'] as { id: string }[]).map((a) => a.id);
    expect(ids.sort()).toEqual([jp, page].sort());
    expect(result.content[0]?.text).toContain('Jean-Pierre Martin (profil');
  });

  it('lister_posts : posts de l’espace sur la période, avec le lien vers Rostra', async () => {
    const result = await call(viewer, 'lister_posts', { depuis: '2026-12-09', jusqua: '2026-12-12' });
    const posts = result.structuredContent?.['posts'] as { texte: string; statut_libelle: string; lien_rostra: string }[];
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ statut_libelle: 'à valider', texte: 'Le document unique, ce n’est pas un classeur.' });
    expect(posts[0]?.lien_rostra).toMatch(new RegExp(`^${APP}/posts/`));
    expect(result.content[0]?.text).not.toContain('autre client');
  });

  it('lister_posts : période invalide ou trop longue refusée, sans exception', async () => {
    expect(await call(viewer, 'lister_posts', { depuis: '2026-01-01', jusqua: '2026-12-31' })).toMatchObject({ isError: true });
    expect(await call(viewer, 'lister_posts', { depuis: 'demain' })).toMatchObject({ isError: true });
    expect(await call(viewer, 'lister_posts', { compte: 'jp' })).toMatchObject({ isError: true });
  });

  it('demander_un_post : une demande au nom de la personne, rédigée puis validée dans Rostra', async () => {
    const result = await call(contributor, 'demander_un_post', { sujet: 'Notre stand au salon Preventica, stand B12, le 8 décembre.', comptes: [jp], liens: ['https://www.preventica.com'] });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain('rien n’est publié sans sa validation');
    const request = await asSystem(db, (trx) => trx.selectFrom('post_requests').select(['created_by', 'raw_text', 'links', 'status']).where('id', '=', result.structuredContent?.['demande'] as string).executeTakeFirstOrThrow());
    expect(request).toMatchObject({ created_by: contributor, status: 'new', links: ['https://www.preventica.com'] });
    const mine = await call(contributor, 'suivre_mes_demandes');
    expect(mine.content[0]?.text).toContain('salon Preventica');
  });

  it('demander_un_post : compte d’un autre client, lecteur, sujet absent : refus lisible', async () => {
    expect(await call(contributor, 'demander_un_post', { sujet: 'Un post', comptes: [foreign] })).toMatchObject({ isError: true });
    const asViewer = await call(viewer, 'demander_un_post', { sujet: 'Un post', comptes: [jp] });
    expect(asViewer).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('rôle') }] });
    expect(await call(contributor, 'demander_un_post', { comptes: [jp] })).toMatchObject({ isError: true });
    expect(await call(contributor, 'demander_un_post', { sujet: 'Un post', comptes: [] })).toMatchObject({ isError: true });
  });

  it('proposer_une_idee : ajoutée à la boîte à idées, au nom de la personne', async () => {
    const result = await call(contributor, 'proposer_une_idee', { titre: 'Journée de la sécurité routière', comptes: [page], date_evenement: '2026-12-15' });
    const idea = await asSystem(db, (trx) => trx.selectFrom('ideas').select(['created_by', 'title', 'event_on', 'all_accounts']).where('id', '=', result.structuredContent?.['idee'] as string).executeTakeFirstOrThrow());
    expect(idea).toMatchObject({ created_by: contributor, title: 'Journée de la sécurité routière', event_on: '2026-12-15', all_accounts: false });
  });

  it('personne qui n’est plus membre de l’espace : refus, avec la marche à suivre', async () => {
    const gone = await createUser(db, 'mcp-parti');
    const result = await call(gone, 'lister_comptes');
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('Reconnectez') }] });
  });
});

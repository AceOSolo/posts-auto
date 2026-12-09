/**
 * M17 : les outils du connecteur MCP. L'assistant agit avec les droits de la personne qui l'a
 * autorisé, dans l'espace choisi, comme si elle utilisait Rostra : la sécurité ligne à ligne
 * et la matrice des droits s'appliquent telles quelles.
 *
 * Mêmes règles que l'application : rien ne part sans validation. L'assistant peut lire, demander
 * un post (rédigé par Rostra, puis validé par le titulaire) ou proposer une idée ; il ne valide,
 * ne modifie et ne publie jamais un post.
 */
import type { PostStatus } from '@posts-auto/core';
import { type Database, type Tx, asUser } from '@posts-auto/db';
import { workspaceRole } from '../access.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import type { MediaWriter } from '../exchange/exchange.ts';
import { createPostRequest, listPostRequests, saveIdea } from '../requests/ideas-requests.ts';
import type { McpPrincipal } from './oauth.ts';

export interface ToolContext {
  readonly db: Database;
  readonly principal: McpPrincipal;
  /** Adresse publique de Rostra, pour les liens vers les posts. */
  readonly appUrl: string;
  readonly now: Date;
}

export interface ToolResult {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
}

export interface ToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: { readonly readOnlyHint: boolean; readonly destructiveHint: boolean; readonly idempotentHint: boolean; readonly openWorldHint: boolean };
}

const STATUS_LABELS: Record<PostStatus, string> = {
  brouillon: 'en préparation',
  a_valider: 'à valider',
  modif: 'modification demandée',
  refuse: 'refusé',
  valide: 'validé',
  en_publication: 'envoi en cours',
  publie: 'publié',
  erreur: 'erreur',
  remplace: 'remplacé',
  abandonne: 'abandonné',
};

const REQUEST_LABELS = { new: 'en attente', in_progress: 'en rédaction', done: 'traitée', impossible: 'impossible' } as const;

const DAY_MS = 86_400_000;
const MAX_WINDOW_DAYS = 62;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Pas de photo par le connecteur : la demande est faite de texte et de liens. */
const NO_MEDIA: MediaWriter = {
  write: async () => {
    throw new RefusedError('photos_non_prises', 'Les photos s’ajoutent dans Rostra.');
  },
};

export const MCP_TOOLS: readonly ToolDefinition[] = [
  {
    name: 'lister_comptes',
    title: 'Comptes LinkedIn',
    description:
      'Liste les comptes LinkedIn de l’espace Rostra (profils des collaborateurs et pages de l’entreprise), avec leur identifiant et leur titulaire. À appeler d’abord pour trouver l’identifiant du compte dont parle l’utilisateur (« le compte de Jean-Pierre », « la page »).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'lister_posts',
    title: 'Posts et décisions',
    description:
      'Liste les posts de l’espace sur une période (par défaut, de 7 jours en arrière à 14 jours en avant ; 62 jours au plus) : compte, créneau, statut (à valider, validé, publié…), texte, décision du titulaire et lien vers Rostra.',
    inputSchema: {
      type: 'object',
      properties: {
        depuis: { type: 'string', description: 'Début de la période, date AAAA-MM-JJ ou date et heure ISO 8601.' },
        jusqua: { type: 'string', description: 'Fin de la période, date AAAA-MM-JJ ou date et heure ISO 8601.' },
        compte: { type: 'string', description: 'Identifiant d’un compte (voir lister_comptes) pour ne garder que ses posts.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'demander_un_post',
    title: 'Demander un post',
    description:
      'Demande à Rostra un post LinkedIn sur un sujet précis, pour un ou plusieurs comptes. Rostra le rédige dans l’heure, dans la voix de chaque compte, puis le titulaire le valide (ou le modifie) dans Rostra avant toute publication : rien n’est publié sans sa validation. Décrire le sujet avec les faits utiles (événement, date, lieu, chiffres, personnes à citer).',
    inputSchema: {
      type: 'object',
      properties: {
        sujet: { type: 'string', description: 'Ce que le post doit raconter, avec les faits utiles. 5 000 caractères au plus.' },
        comptes: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Identifiants des comptes concernés (voir lister_comptes).' },
        date_souhaitee: { type: 'string', description: 'Date et heure de publication souhaitées, ISO 8601 avec fuseau. Absente : au premier créneau libre.' },
        liens: { type: 'array', items: { type: 'string' }, maxItems: 10, description: 'Liens utiles (article, page d’inscription…).' },
      },
      required: ['sujet', 'comptes'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'proposer_une_idee',
    title: 'Proposer une idée',
    description:
      'Ajoute une idée de sujet à la boîte à idées de l’espace. L’équipe la retient ou l’écarte ; la rédaction de Rostra la place ensuite quand elle est pertinente. Pour un post précis à une date donnée, utiliser plutôt demander_un_post.',
    inputSchema: {
      type: 'object',
      properties: {
        titre: { type: 'string', description: 'Le sujet en une ligne, 300 caractères au plus.' },
        details: { type: 'string', description: 'Précisions utiles, 4 000 caractères au plus.' },
        lien: { type: 'string', description: 'Un lien de référence.' },
        comptes: { type: 'array', items: { type: 'string' }, description: 'Comptes concernés ; absent ou vide : tous les comptes.' },
        date_evenement: { type: 'string', description: 'Date de l’événement lié, AAAA-MM-JJ.' },
      },
      required: ['titre'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'suivre_mes_demandes',
    title: 'Suivre mes demandes',
    description: 'Liste les 20 dernières demandes de post faites par l’utilisateur, avec leur état et les posts rédigés (statut, créneau, lien vers Rostra).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

class InvalidArguments extends Error {}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new InvalidArguments(`« ${key} » doit être un texte.`);
  return value;
}

function stringList(args: Record<string, unknown>, key: string): string[] {
  const value = args[key];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new InvalidArguments(`« ${key} » doit être une liste de textes.`);
  return value as string[];
}

function accountIds(args: Record<string, unknown>): string[] {
  const ids = stringList(args, 'comptes');
  if (ids.some((id) => !UUID.test(id))) throw new InvalidArguments('Identifiant de compte invalide : utilisez ceux de lister_comptes.');
  return ids;
}

/** « 2026-12-10 » (début ou fin de journée, en UTC) ou date et heure ISO 8601. */
function moment(raw: string | undefined, key: string, endOfDay = false): Date | undefined {
  if (raw === undefined) return undefined;
  const value = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T${endOfDay ? '23:59:59' : '00:00:00'}Z` : raw;
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || !/^\d{4}-\d{2}-\d{2}T/.test(value)) throw new InvalidArguments(`« ${key} » : date invalide (AAAA-MM-JJ ou ISO 8601).`);
  return date;
}

async function requireMember(trx: Tx, principal: McpPrincipal) {
  const role = await workspaceRole(trx, principal.userId, principal.workspaceId);
  if (role === null) throw new NotFoundError('Espace');
  return role;
}

function localTime(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('fr-FR', { timeZone: timezone, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(date);
}

const text = (value: string, structured?: Record<string, unknown>): ToolResult => ({ content: [{ type: 'text', text: value }], ...(structured === undefined ? {} : { structuredContent: structured }) });

async function listAccountsTool(ctx: ToolContext): Promise<ToolResult> {
  const { principal } = ctx;
  const { workspace, accounts } = await asUser(ctx.db, principal.userId, async (trx) => {
    await requireMember(trx, principal);
    const ws = await trx.selectFrom('workspaces').select('name').where('id', '=', principal.workspaceId).executeTakeFirstOrThrow();
    const rows = await trx
      .selectFrom('social_accounts as a')
      .leftJoin('users as u', 'u.id', 'a.holder_user_id')
      .select(['a.id', 'a.kind', 'a.display_name', 'a.status', 'u.full_name'])
      .where('a.workspace_id', '=', principal.workspaceId)
      .where('a.status', '<>', 'revoked')
      .orderBy('a.kind')
      .orderBy('a.display_name')
      .execute();
    return { workspace: ws.name, accounts: rows };
  });
  const list = accounts.map((a) => ({
    id: a.id,
    type: a.kind === 'page' ? 'page' : 'profil',
    nom: a.display_name,
    titulaire: a.full_name,
    connecte: a.status === 'connected',
  }));
  const lines = list.map((a) => `- ${a.nom ?? 'Sans nom'} (${a.type}${a.titulaire ? `, titulaire : ${a.titulaire}` : ''}${a.connecte ? '' : ', à reconnecter'}) — id ${a.id}`);
  return text(list.length === 0 ? `Aucun compte LinkedIn dans l’espace « ${workspace} ».` : `Comptes LinkedIn de l’espace « ${workspace} » :\n${lines.join('\n')}`, { espace: workspace, comptes: list });
}

async function listPostsTool(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const { principal } = ctx;
  const from = moment(optionalString(args, 'depuis'), 'depuis') ?? new Date(ctx.now.getTime() - 7 * DAY_MS);
  const to = moment(optionalString(args, 'jusqua'), 'jusqua', true) ?? new Date(ctx.now.getTime() + 14 * DAY_MS);
  if (to.getTime() < from.getTime()) throw new InvalidArguments('La fin de la période précède son début.');
  if (to.getTime() - from.getTime() > MAX_WINDOW_DAYS * DAY_MS) throw new InvalidArguments(`La période ne peut pas dépasser ${MAX_WINDOW_DAYS} jours.`);
  const account = optionalString(args, 'compte');
  if (account !== undefined && !UUID.test(account)) throw new InvalidArguments('Identifiant de compte invalide : utilisez ceux de lister_comptes.');
  const { timezone, rows } = await asUser(ctx.db, principal.userId, async (trx) => {
    await requireMember(trx, principal);
    const ws = await trx.selectFrom('workspaces').select('timezone').where('id', '=', principal.workspaceId).executeTakeFirstOrThrow();
    let query = trx
      .selectFrom('posts as p')
      .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
      .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
      .leftJoin('users as d', 'd.id', 'p.decided_by')
      .select(['p.id', 'p.status', 'p.scheduled_at', 'p.published_at', 'p.external_post_url', 'p.decision_note', 'p.decided_at', 'a.id as account_id', 'a.display_name', 'v.body', 'd.full_name as decided_by'])
      .where('p.workspace_id', '=', principal.workspaceId)
      .where('p.status', '<>', 'remplace')
      .where('p.scheduled_at', '>=', from)
      .where('p.scheduled_at', '<=', to)
      .orderBy('p.scheduled_at')
      .limit(100);
    if (account !== undefined) query = query.where('p.account_id', '=', account);
    return { timezone: ws.timezone, rows: await query.execute() };
  });
  const posts = rows.map((p) => ({
    id: p.id,
    compte: p.display_name,
    compte_id: p.account_id,
    statut: p.status,
    statut_libelle: STATUS_LABELS[p.status],
    creneau: p.scheduled_at.toISOString(),
    creneau_local: localTime(p.scheduled_at, timezone),
    texte: p.body ?? '',
    decision: p.decided_at === null ? null : { par: p.decided_by, note: p.decision_note },
    publie_le: p.published_at?.toISOString() ?? null,
    lien_linkedin: p.external_post_url,
    lien_rostra: `${ctx.appUrl}/posts/${p.id}`,
  }));
  if (posts.length === 0) return text('Aucun post sur cette période.', { posts: [] });
  const lines = posts.map((p) => {
    const note = p.decision?.note ? ` — note : « ${p.decision.note} »` : '';
    const excerpt = p.texte.length > 280 ? `${p.texte.slice(0, 280)}…` : p.texte;
    return `• ${p.creneau_local}, ${p.compte} : ${p.statut_libelle}${note}\n  ${excerpt.replace(/\n+/g, ' ')}\n  ${p.lien_rostra}`;
  });
  return text(`${posts.length} post(s) :\n${lines.join('\n')}`, { posts });
}

async function requestPostTool(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const subject = optionalString(args, 'sujet');
  if (subject === undefined) throw new InvalidArguments('« sujet » est obligatoire.');
  const ids = accountIds(args);
  if (ids.length === 0) throw new InvalidArguments('Indiquez au moins un compte (voir lister_comptes).');
  const wishedAt = moment(optionalString(args, 'date_souhaitee'), 'date_souhaitee');
  const links = stringList(args, 'liens');
  const requestId = await createPostRequest(ctx.db, NO_MEDIA, ctx.principal.userId, ctx.principal.workspaceId, { rawText: subject, accountIds: ids, wishedAt: wishedAt ?? null, links }, ctx.now);
  return text(
    `Demande enregistrée. Rostra rédige le post dans l’heure, puis le titulaire de chaque compte le valide dans Rostra : rien n’est publié sans sa validation. Suivi : ${ctx.appUrl}/demandes`,
    { demande: requestId, comptes: ids.length },
  );
}

async function proposeIdeaTool(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const title = optionalString(args, 'titre');
  if (title === undefined) throw new InvalidArguments('« titre » est obligatoire.');
  const ideaId = await saveIdea(
    ctx.db,
    ctx.principal.userId,
    ctx.principal.workspaceId,
    null,
    { title, details: optionalString(args, 'details') ?? null, link: optionalString(args, 'lien') ?? null, eventOn: optionalString(args, 'date_evenement') ?? null, accountIds: accountIds(args) },
    ctx.now,
  );
  return text(`Idée ajoutée à la boîte à idées : ${ctx.appUrl}/idees`, { idee: ideaId });
}

async function myRequestsTool(ctx: ToolContext): Promise<ToolResult> {
  const { requests } = await listPostRequests(ctx.db, ctx.principal.userId, ctx.principal.workspaceId, { mine: true, limit: 20 });
  const list = requests.map((r) => ({
    id: r.id,
    sujet: r.rawText ?? r.title ?? r.details,
    etat: REQUEST_LABELS[r.status],
    suivi: r.followup,
    creee_le: r.createdAt.toISOString(),
    posts: r.posts.map((p) => ({ id: p.id, statut: STATUS_LABELS[p.status], creneau: p.scheduledAt.toISOString(), lien_rostra: `${ctx.appUrl}/posts/${p.id}` })),
  }));
  if (list.length === 0) return text('Aucune demande de post pour l’instant.', { demandes: [] });
  const lines = list.map((r) => {
    const subject = (r.sujet ?? '').replace(/\n+/g, ' ');
    const posts = r.posts.map((p) => `${p.statut} (${p.lien_rostra})`).join(', ');
    return `• ${subject.length > 120 ? `${subject.slice(0, 120)}…` : subject} : ${r.etat}${r.suivi ? ` — ${r.suivi}` : ''}${posts ? `\n  Posts : ${posts}` : ''}`;
  });
  return text(lines.join('\n'), { demandes: list });
}

const HANDLERS: Record<string, (ctx: ToolContext, args: Record<string, unknown>) => Promise<ToolResult>> = {
  lister_comptes: listAccountsTool,
  lister_posts: listPostsTool,
  demander_un_post: requestPostTool,
  proposer_une_idee: proposeIdeaTool,
  suivre_mes_demandes: myRequestsTool,
};

export const isKnownTool = (name: string): boolean => Object.hasOwn(HANDLERS, name);

const failure = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

/** Exécute un outil. Une règle métier refusée devient un résultat en erreur, lisible par l'assistant. */
export async function callTool(ctx: ToolContext, name: string, rawArgs: unknown): Promise<ToolResult> {
  const handler = HANDLERS[name];
  if (handler === undefined) return failure(`Outil inconnu : ${name}.`);
  if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) return failure('Les arguments doivent être un objet.');
  try {
    return await handler(ctx, (rawArgs ?? {}) as Record<string, unknown>);
  } catch (error) {
    if (error instanceof InvalidArguments) return failure(error.message);
    if (error instanceof RefusedError) return failure(error.message);
    if (error instanceof ForbiddenError) return failure('Votre rôle dans cet espace ne permet pas cette action.');
    if (error instanceof NotFoundError) return failure('Espace inaccessible : vous n’en êtes plus membre, ou il a été fermé. Reconnectez l’assistant.');
    throw error;
  }
}

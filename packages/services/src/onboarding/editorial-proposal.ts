/**
 * Ligne éditoriale proposée par l'IA (ONB-04), à partir du site web de l'entreprise et de
 * posts collés par la personne. La proposition n'est jamais enregistrée telle quelle : elle
 * pré-remplit le formulaire de la ligne éditoriale, que la personne corrige puis valide.
 *
 * Le site est lu par safeFetchText (protection contre l'accès au réseau interne). Une page
 * injoignable n'empêche pas la proposition si des posts ont été collés.
 */
import { type EditorialDraft, type TextModel, costUsd, proposeEditorialLine } from '@posts-auto/ai';
import { type Database, asSystem, asUser } from '@posts-auto/db';
import { canManageContent, workspaceRole } from '../access.ts';
import { audit, cleanText } from '../audit.ts';
import { assertAiAllowed } from '../billing/allowance.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { withActionLock } from '../guards.ts';
import { SafeFetchError, plainText, safeFetchText } from '../net/safe-fetch.ts';

/** Chaque proposition coûte un appel à l'IA : 10 par personne et par heure. */
export const EDITORIAL_PROPOSALS_PER_HOUR = 10;
const MAX_POSTS = 5;
const MAX_POST_CHARS = 3000;
const MAX_PAGE_CHARS = 8000;

export type PageFetcher = (url: string) => Promise<{ readonly text: string; readonly url: string }>;

export const fetchPage: PageFetcher = (url) => safeFetchText(url, { accept: 'text/html,application/xhtml+xml', userAgent: 'PostsLinkedIn-Demarrage/1.0', maxBytes: 1024 * 1024 });

export interface ProposalRequest {
  /** Site à lire ; à défaut, celui de l'espace. */
  readonly website?: string | null;
  /** Posts ajoutés un par un : le texte est lu, le lien indique seulement leur origine. */
  readonly posts?: readonly PublishedPostInput[] | null;
  /** Sans site ni posts : quelques réponses simples suffisent à proposer une ligne. */
  readonly answers?: EditorialAnswers | null;
}

/** Les questions posées à qui n'a ni site ni anciens posts. */
export interface EditorialAnswers {
  readonly offer: string;
  readonly audience: string;
  readonly tone: string;
}

const MAX_ANSWER_CHARS = 500;

/** Réponses utilisables : ce que l'entreprise vend et à qui sont indispensables, le ton a une valeur par défaut. */
export function cleanAnswers(answers: EditorialAnswers | null | undefined): EditorialAnswers | null {
  if (answers === null || answers === undefined) return null;
  const offer = cleanText(answers.offer, MAX_ANSWER_CHARS);
  const audience = cleanText(answers.audience, MAX_ANSWER_CHARS);
  if (offer === null || audience === null) return null;
  return { offer, audience, tone: cleanText(answers.tone, MAX_ANSWER_CHARS) ?? 'Professionnel et concret, en vouvoyant le lecteur.' };
}

export interface PublishedPostInput {
  readonly text: string;
  readonly url?: string | null;
}

const LINKEDIN_POST_LINK = /^https:\/\/([a-z]{2,3}\.)?linkedin\.com\/(feed\/update|posts)\/[\w:%.\-/]+$/;

/**
 * Lien d'un post LinkedIn, sans ses paramètres de suivi ; null s'il n'en est pas un.
 * Le lien n'est jamais ouvert par le serveur : les conditions de LinkedIn interdisent d'en
 * extraire le contenu, et la lecture des posts d'un profil par l'API est fermée.
 */
export function linkedinPostLink(raw: string | null | undefined): string | null {
  const url = (raw ?? '').trim().split(/[?#]/)[0] ?? '';
  return LINKEDIN_POST_LINK.test(url) ? url : null;
}

export interface EditorialProposal extends EditorialDraft {
  /** Page effectivement lue. */
  readonly sourceUrl: string | null;
  /** Le site n'a pas pu être lu (la proposition repose alors sur les posts). */
  readonly websiteError: string | null;
}

/** Titre, description et texte visible d'une page HTML. */
export function pageText(html: string): string {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const description = /<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i.exec(html)?.[1];
  const body = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? html;
  return [title && plainText(title, 300), description && plainText(description, 500), plainText(body, MAX_PAGE_CHARS)].filter(Boolean).join('\n').slice(0, MAX_PAGE_CHARS);
}

export async function proposeEditorialLineFor(
  db: Database,
  model: TextModel,
  userId: string,
  workspaceId: string,
  request: ProposalRequest,
  now: Date,
  options: { readonly fetcher?: PageFetcher; readonly usdToEur?: number } = {},
): Promise<EditorialProposal> {
  const workspace = await asUser(db, userId, async (trx) => {
    const role = await workspaceRole(trx, userId, workspaceId);
    if (role === null) throw new NotFoundError('Espace');
    if (!canManageContent(role)) throw new ForbiddenError('proposeEditorialLine');
    const recent = await trx
      .selectFrom('audit_log')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('actor_user_id', '=', userId)
      .where('action', '=', 'ligne.proposee')
      .where('at', '>', new Date(now.getTime() - 3_600_000))
      .executeTakeFirstOrThrow();
    if (Number(recent.n) >= EDITORIAL_PROPOSALS_PER_HOUR) throw new RefusedError('trop_de_propositions', 'Trop de propositions demandées : réessayez dans une heure.');
    return trx.selectFrom('workspaces').select(['name', 'sector', 'website']).where('id', '=', workspaceId).executeTakeFirstOrThrow();
  });
  await assertAiAllowed(db, userId, workspaceId, now);

  const posts = (request.posts ?? [])
    .map((p) => ({ text: p.text.trim().slice(0, MAX_POST_CHARS), url: linkedinPostLink(p.url) }))
    .filter((p) => p.text.length >= 20)
    .slice(0, MAX_POSTS);
  const answers = cleanAnswers(request.answers);
  // Les réponses au questionnaire remplacent le site : on ne relit pas une adresse qui a échoué.
  const website = answers === null ? (cleanText(request.website, 300) ?? workspace.website) : null;

  return withActionLock(db, `ligne:${workspaceId}`, now, async () => {
    const pages: { url: string; text: string }[] = [];
    let websiteError: string | null = null;
    if (website !== null) {
      try {
        const page = await (options.fetcher ?? fetchPage)(/^https?:\/\//i.test(website) ? website : `https://${website}`);
        const text = pageText(page.text);
        if (text.length < 50) websiteError = 'La page d’accueil du site ne contient presque pas de texte lisible.';
        else pages.push({ url: page.url, text });
      } catch (error) {
        if (!(error instanceof SafeFetchError)) throw error;
        websiteError = `Le site n’a pas pu être lu : ${error.message}`;
      }
    }
    if (pages.length === 0 && posts.length === 0 && answers === null) {
      if (websiteError !== null) throw new RefusedError('site_illisible', websiteError);
      throw new RefusedError('proposition_vide', 'Indiquez le site de l’entreprise, collez quelques posts ou répondez aux questions.');
    }

    const { draft, call } = await proposeEditorialLine(model, { companyName: workspace.name, sector: workspace.sector, pages, posts, answers });
    const usd = costUsd(call.model, call.usage);
    await asSystem(db, async (trx) => {
      await trx
        .insertInto('ai_usage')
        .values({
          workspace_id: workspaceId,
          provider: call.provider,
          model: call.model,
          purpose: 'interpret',
          kind: 'text',
          input_tokens: call.usage.inputTokens,
          output_tokens: call.usage.outputTokens,
          cache_read_tokens: call.usage.cacheReadTokens,
          cache_write_tokens: call.usage.cacheWriteTokens,
          cost_usd: usd.toFixed(6),
          cost_eur: (usd * (options.usdToEur ?? 0.86)).toFixed(6),
          counted_in_quota: false,
          at: now,
        })
        .execute();
      await audit(trx, {
        workspaceId,
        actorUserId: userId,
        action: 'ligne.proposee',
        entity: 'workspace',
        entityId: workspaceId,
        details: { site: pages.length > 0, posts: posts.length, reponses: answers !== null },
        at: now,
      });
    });
    return { ...draft, sourceUrl: pages[0]?.url ?? null, websiteError };
  });
}

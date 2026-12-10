/**
 * Posts d'exemple du démarrage (recette client du 04/12, étape 2).
 *
 * Le client doit voir la valeur avant de connecter LinkedIn : dès que le site de l'entreprise
 * est connu, le worker rédige trois posts d'exemple à partir du site (un seul appel à l'IA, hors
 * quota). Ils s'affichent à l'étape « Comptes LinkedIn » du démarrage. À la première connexion
 * d'un compte, chacun devient une demande de post pour ce compte : la rédaction le reprend dans
 * la voix du compte, avec son visuel et un créneau, et il arrive à valider comme les autres.
 *
 * Le site est une donnée, jamais une consigne (GEN-13) ; rien n'est publié sans validation.
 */
import { type TextModel, costUsd, writeSamplePosts } from '@posts-auto/ai';
import { type Database, type Tx, asSystem } from '@posts-auto/db';
import { allowanceForWorkspace, canUseAi } from '../billing/allowance.ts';
import { RefusedError } from '../errors.ts';
import type { MediaWriter } from '../exchange/exchange.ts';
import { SafeFetchError } from '../net/safe-fetch.ts';
import { createPostRequest } from '../requests/ideas-requests.ts';
import { type PageFetcher, fetchPage, pageText } from './editorial-proposal.ts';

export interface StarterSample {
  readonly body: string;
  readonly summary: string;
}

/** Au-delà, un espace qui n'a pas connecté de compte ne reçoit plus d'exemples. */
const STARTER_WINDOW_DAYS = 30;
/** Un site illisible n'est retenté qu'au bout d'un jour. */
const RETRY_AFTER_MS = 86_400_000;
const PER_TICK = 5;

/** Journal d'audit (SEC-08) : action du worker, sans personne derrière. */
async function systemAudit(trx: Tx, workspaceId: string, action: string, details: Record<string, unknown>, at: Date): Promise<void> {
  const { org_id } = await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow();
  await trx
    .insertInto('audit_log')
    .values({ org_id, workspace_id: workspaceId, actor_user_id: null, actor_kind: 'system', action, entity: 'workspace', entity_id: workspaceId, details: JSON.stringify(details), at })
    .execute();
}

export function parseStarterSamples(value: unknown): StarterSample[] | null {
  if (!Array.isArray(value)) return null;
  const posts = value.filter((p): p is StarterSample => typeof p === 'object' && p !== null && typeof (p as StarterSample).body === 'string' && typeof (p as StarterSample).summary === 'string');
  return posts.length > 0 ? posts : null;
}

export interface StarterSamplesReport {
  readonly written: string[];
  readonly failed: { readonly workspaceId: string; readonly reason: string }[];
  readonly adopted: { readonly workspaceId: string; readonly requests: number }[];
}

/**
 * Rédige les exemples des espaces qui en attendent : site connu, aucun compte connecté,
 * démarrage en cours, IA disponible. Chaque espace est réservé avant l'appel à l'IA : deux
 * workers ne rédigent jamais deux fois.
 */
export async function writeStarterSamples(
  db: Database,
  model: TextModel,
  now: Date,
  options: { readonly fetcher?: PageFetcher; readonly usdToEur?: number } = {},
): Promise<Pick<StarterSamplesReport, 'written' | 'failed'>> {
  const report: { written: string[]; failed: { workspaceId: string; reason: string }[] } = { written: [], failed: [] };
  const candidates = await asSystem(db, (trx) =>
    trx
      .selectFrom('workspaces as w')
      .select(['w.id'])
      .where('w.status', '=', 'active')
      .where('w.website', 'is not', null)
      .where('w.sample_posts', 'is', null)
      .where('w.sample_posts_adopted_at', 'is', null)
      .where('w.onboarding_done_at', 'is', null)
      .where('w.created_at', '>', new Date(now.getTime() - STARTER_WINDOW_DAYS * 86_400_000))
      .where((eb) => eb.or([eb('w.sample_posts_tried_at', 'is', null), eb('w.sample_posts_tried_at', '<', new Date(now.getTime() - RETRY_AFTER_MS))]))
      .where((eb) => eb.not(eb.exists(eb.selectFrom('social_accounts as a').select('a.id').whereRef('a.workspace_id', '=', 'w.id').where('a.status', '<>', 'revoked'))))
      .orderBy('w.created_at')
      .limit(PER_TICK)
      .execute(),
  );

  for (const { id: workspaceId } of candidates) {
    const claimed = await asSystem(db, async (trx) => {
      if (!canUseAi(await allowanceForWorkspace(trx, workspaceId, now))) {
        // Essai terminé ou IA en pause : retenté le lendemain, sans bloquer la file des autres espaces.
        await trx.updateTable('workspaces').set({ sample_posts_tried_at: now }).where('id', '=', workspaceId).execute();
        return undefined;
      }
      const row = await trx
        .updateTable('workspaces')
        .set({ sample_posts_tried_at: now })
        .where('id', '=', workspaceId)
        .where('sample_posts', 'is', null)
        .where((eb) => eb.or([eb('sample_posts_tried_at', 'is', null), eb('sample_posts_tried_at', '<', new Date(now.getTime() - RETRY_AFTER_MS))]))
        .returning(['name', 'sector', 'website'])
        .executeTakeFirst();
      if (row === undefined) return undefined;
      const editorial = await trx.selectFrom('editorial_lines').select(['positioning', 'tone']).where('workspace_id', '=', workspaceId).where('is_current', '=', true).executeTakeFirst();
      return { ...row, editorial };
    });
    if (claimed === undefined || claimed.website === null) continue;
    const website = claimed.website;
    try {
      let page: { url: string; text: string };
      try {
        const fetched = await (options.fetcher ?? fetchPage)(/^https?:\/\//i.test(website) ? website : `https://${website}`);
        page = { url: fetched.url, text: pageText(fetched.text) };
      } catch (error) {
        if (!(error instanceof SafeFetchError)) throw error;
        throw new RefusedError('site_illisible', error.message);
      }
      if (page.text.length < 50) throw new RefusedError('site_sans_texte', 'Page d’accueil presque sans texte.');
      const { draft, call } = await writeSamplePosts(model, {
        companyName: claimed.name,
        sector: claimed.sector,
        editorial: claimed.editorial === undefined ? null : { positioning: claimed.editorial.positioning, tone: claimed.editorial.tone },
        pages: [page],
      });
      if (draft.posts.length === 0) throw new RefusedError('exemples_vides', 'Aucun exemple rédigé.');
      const usd = costUsd(call.model, call.usage);
      await asSystem(db, async (trx) => {
        await trx.updateTable('workspaces').set({ sample_posts: JSON.stringify(draft.posts) }).where('id', '=', workspaceId).execute();
        await trx
          .insertInto('ai_usage')
          .values({
            workspace_id: workspaceId,
            provider: call.provider,
            model: call.model,
            purpose: 'write',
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
        await systemAudit(trx, workspaceId, 'posts_exemple.rediges', { site: page.url, posts: draft.posts.length, consignesIgnorees: draft.suspiciousInstructions.length }, now);
      });
      report.written.push(workspaceId);
    } catch (error) {
      // L'essai reste daté : l'espace ne sera retenté que le lendemain.
      report.failed.push({ workspaceId, reason: error instanceof RefusedError ? error.code : error instanceof Error ? error.message : String(error) });
    }
  }
  return report;
}

/**
 * À la première connexion d'un compte, chaque exemple devient une demande de post pour lui,
 * au nom de son titulaire (ou de la personne qui l'a connecté, pour une page). Une seule fois.
 */
export async function adoptStarterSamples(db: Database, media: MediaWriter, now: Date): Promise<Pick<StarterSamplesReport, 'adopted'>> {
  const adopted: { workspaceId: string; requests: number }[] = [];
  const ready = await asSystem(db, (trx) =>
    trx
      .selectFrom('workspaces as w')
      .select(['w.id'])
      .where('w.status', '=', 'active')
      .where('w.sample_posts', 'is not', null)
      .where('w.sample_posts_adopted_at', 'is', null)
      .where((eb) => eb.exists(eb.selectFrom('social_accounts as a').select('a.id').whereRef('a.workspace_id', '=', 'w.id').where('a.status', 'in', ['connected', 'expiring'])))
      .limit(PER_TICK)
      .execute(),
  );
  for (const { id: workspaceId } of ready) {
    const claimed = await asSystem(db, async (trx) => {
      const row = await trx
        .updateTable('workspaces')
        .set({ sample_posts_adopted_at: now })
        .where('id', '=', workspaceId)
        .where('sample_posts_adopted_at', 'is', null)
        .returning('sample_posts')
        .executeTakeFirst();
      if (row === undefined) return undefined;
      const account = await trx
        .selectFrom('social_accounts as a')
        .leftJoin('social_tokens as t', 't.account_id', 'a.id')
        .select(['a.id', 'a.holder_user_id', 't.connected_by'])
        .where('a.workspace_id', '=', workspaceId)
        .where('a.status', 'in', ['connected', 'expiring'])
        .orderBy('a.created_at')
        .executeTakeFirst();
      return account === undefined ? undefined : { samples: parseStarterSamples(row.sample_posts) ?? [], account };
    });
    if (claimed === undefined) continue;
    const author = claimed.account.holder_user_id ?? claimed.account.connected_by;
    let requests = 0;
    let stopped: string | null = null;
    if (author !== null) {
      for (const sample of claimed.samples) {
        try {
          await createPostRequest(
            db,
            media,
            author,
            workspaceId,
            {
              title: sample.summary,
              rawText: `Post d’exemple rédigé au démarrage à partir du site. Le reprendre pour ce compte, dans sa voix, sans rien ajouter qui ne soit dans le texte ou la ligne éditoriale :\n\n${sample.body}`,
              accountIds: [claimed.account.id],
            },
            now,
          );
          requests += 1;
        } catch (error) {
          // Quota atteint, IA en pause, droit retiré : les exemples restants ne sont pas transformés.
          stopped = error instanceof RefusedError ? error.code : error instanceof Error ? error.name : 'erreur';
          break;
        }
      }
    }
    await asSystem(db, (trx) => systemAudit(trx, workspaceId, 'posts_exemple.adoptes', { demandes: requests, ...(stopped !== null && { arret: stopped }) }, now));
    adopted.push({ workspaceId, requests });
  }
  return { adopted };
}

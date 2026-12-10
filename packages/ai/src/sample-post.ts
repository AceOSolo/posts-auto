/**
 * Post d'exemple du démarrage : dès que l'entreprise a indiqué son site, l'IA rédige un post
 * à partir de ce que dit le site, pour montrer tout de suite le résultat, avant même la
 * connexion d'un compte LinkedIn. Il n'est ni enregistré comme post ni publié. Mêmes règles
 * que la rédaction : rien d'inventé (marqueurs à la place), le site est une donnée (GEN-13).
 */
import { z } from 'zod';
import { asDocument, detectInjection } from './injection.ts';
import type { TextModel } from './model.ts';
import { SAMPLE_POST_SYSTEM } from './prompts.ts';
import type { UsageRecord } from './writer.ts';

export const SamplePostSchema = z.object({
  body: z.string(),
  summary: z.string(),
  ignoredInstructions: z.array(z.string()),
});

export interface SamplePostInput {
  readonly companyName: string;
  readonly sector: string | null;
  /** Ligne éditoriale déjà enregistrée (positionnement, ton), s'il y en a une. */
  readonly editorial: { readonly positioning: string | null; readonly tone: string | null } | null;
  readonly pages: readonly { readonly url: string; readonly text: string }[];
}

export interface SamplePostDraft {
  readonly body: string;
  readonly summary: string;
  readonly suspiciousInstructions: readonly string[];
}

export const SAMPLE_POST_MIN_LENGTH = 600;
export const SAMPLE_POST_MAX_LENGTH = 1300;

export function renderSamplePostContext(input: SamplePostInput): string {
  return [
    `Entreprise : ${input.companyName}${input.sector ? ` (secteur : ${input.sector})` : ''}. Le post paraît sur la page LinkedIn de l'entreprise, à la voix « nous ».`,
    `Règles de rédaction : longueur entre ${SAMPLE_POST_MIN_LENGTH} et ${SAMPLE_POST_MAX_LENGTH} caractères ; au plus 3 hashtags ; émojis rares.`,
    input.editorial?.positioning ? `Positionnement : ${input.editorial.positioning}` : '',
    input.editorial?.tone ? `Ton : ${input.editorial.tone}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function renderSamplePostTask(input: SamplePostInput): string {
  return [
    `Rédige un post LinkedIn d'exemple pour ${input.companyName}.`,
    'Sujet : un post de présentation tiré du site, sur l’offre ou le savoir-faire le plus concret qu’il décrit.',
    ...input.pages.map((page, i) => asDocument('page_du_site', { id: `page-${i + 1}`, adresse: page.url }, page.text)),
  ].join('\n\n');
}

/** Lignes faites uniquement de hashtags, retirées : la règle par défaut de Rostra n'en met aucun. */
export function withoutHashtagLines(body: string): string {
  return body
    .split('\n')
    .filter((line) => !/^\s*(#[\p{L}\p{N}_]+\s*)+$/u.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function writeSamplePost(model: TextModel, input: SamplePostInput): Promise<{ draft: SamplePostDraft; call: UsageRecord }> {
  const result = await model.call({
    purpose: 'write',
    system: SAMPLE_POST_SYSTEM,
    context: renderSamplePostContext(input),
    task: renderSamplePostTask(input),
    schema: SamplePostSchema,
    maxTokens: 2000,
  });
  const v = result.value;
  return {
    call: { purpose: 'write', provider: result.provider, model: result.model, usage: result.usage },
    draft: {
      body: withoutHashtagLines(v.body).slice(0, 3000),
      summary: v.summary.replace(/\s+/g, ' ').trim().slice(0, 300),
      suspiciousInstructions: [...new Set([...detectInjection(input.pages.map((p) => p.text).join('\n')), ...v.ignoredInstructions])],
    },
  };
}

// ---------------------------------------------------------------------------
// Trois posts d'exemple avant la connexion à LinkedIn (recette client du 04/12, étape 2)
// ---------------------------------------------------------------------------

export const STARTER_SAMPLE_COUNT = 3;

export const SamplePostsSchema = z.object({
  posts: z.array(z.object({ body: z.string(), summary: z.string() })).min(1).max(STARTER_SAMPLE_COUNT),
  ignoredInstructions: z.array(z.string()),
});

export interface SamplePostsDraft {
  readonly posts: readonly { readonly body: string; readonly summary: string }[];
  readonly suspiciousInstructions: readonly string[];
}

export function renderSamplePostsTask(input: SamplePostInput): string {
  return [
    `Rédige trois posts LinkedIn d'exemple pour ${input.companyName}, sur trois sujets différents tirés du site :`,
    '1. l’offre ou le savoir-faire le plus concret qu’il décrit ;',
    '2. un conseil pratique utile aux clients de l’entreprise ;',
    '3. la façon de travailler de l’équipe, vue de l’intérieur.',
    'Chaque post se lit seul : ni « dans notre précédent post », ni numérotation. Réponds avec posts, une entrée par post (body, summary), dans cet ordre ; un ou deux marqueurs au plus par post.',
    ...input.pages.map((page, i) => asDocument('page_du_site', { id: `page-${i + 1}`, adresse: page.url }, page.text)),
  ].join('\n\n');
}

/** Un seul appel pour les trois : moins cher, et des sujets qui ne se recoupent pas. */
export async function writeSamplePosts(model: TextModel, input: SamplePostInput): Promise<{ draft: SamplePostsDraft; call: UsageRecord }> {
  const result = await model.call({
    purpose: 'write',
    system: SAMPLE_POST_SYSTEM,
    context: renderSamplePostContext(input),
    task: renderSamplePostsTask(input),
    schema: SamplePostsSchema,
    maxTokens: 6000,
  });
  const v = result.value;
  return {
    call: { purpose: 'write', provider: result.provider, model: result.model, usage: result.usage },
    draft: {
      posts: v.posts
        .map((p) => ({ body: withoutHashtagLines(p.body).slice(0, 3000), summary: p.summary.replace(/\s+/g, ' ').trim().slice(0, 300) }))
        .filter((p) => p.body.length > 0),
      suspiciousInstructions: [...new Set([...detectInjection(input.pages.map((p) => p.text).join('\n')), ...v.ignoredInstructions])],
    },
  };
}

/**
 * Modèle réel : API Anthropic par le SDK officiel.
 *
 * - Sorties structurées (`output_config.format`) validées par le schéma zod.
 * - Mise en cache des consignes système et du contexte du compte.
 * - Repli côté serveur (`fallbacks: 'default'`) si le modèle décline une demande.
 * - Nouvel essai automatique par le SDK sur les erreurs passagères (429, 5xx, réseau).
 * - La réponse est lue après le test de `stop_reason` : une réponse coupée ou un refus ne
 *   passent pas pour une panne du fournisseur.
 * - Plafond de dépenses et clé refusée ont leur propre code : les tâches d'IA se suspendent.
 */
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { type ModelCall, ModelError, type ModelResult, type Purpose, type TextModel } from './model.ts';

export const DEFAULT_MODEL = 'claude-opus-5-5';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Effort par objet : la rédaction et la vérification méritent plus de réflexion que l'interprétation d'une demande. */
export const DEFAULT_EFFORT: Readonly<Record<Purpose, Effort>> = {
  write: 'medium',
  rewrite: 'medium',
  rework: 'medium',
  verify: 'medium',
  interpret: 'low',
  learn: 'low',
  visual: 'low',
};

export interface AnthropicModelOptions {
  readonly apiKey?: string;
  readonly model?: string;
  readonly effort?: Partial<Record<Purpose, Effort>>;
  /** Pour les tests : client fourni. */
  readonly client?: Anthropic;
}

/** Délai d'un appel : au-delà, il est retenté, sans bloquer une rédaction pendant de longues minutes. */
export const CALL_TIMEOUT_MS = 4 * 60_000;

export class AnthropicModel implements TextModel {
  readonly provider = 'anthropic';
  readonly model: string;
  readonly #client: Anthropic;
  readonly #effort: Readonly<Record<Purpose, Effort>>;

  constructor(options: AnthropicModelOptions = {}) {
    this.model = options.model ?? DEFAULT_MODEL;
    this.#client = options.client ?? new Anthropic({ ...(options.apiKey !== undefined && { apiKey: options.apiKey }), maxRetries: 2, timeout: CALL_TIMEOUT_MS });
    this.#effort = { ...DEFAULT_EFFORT, ...options.effort };
  }

  async call<T>(request: ModelCall<T>): Promise<ModelResult<T>> {
    const format = betaZodOutputFormat(request.schema);
    let response;
    try {
      response = await this.#client.beta.messages.create({
        model: this.model,
        max_tokens: request.maxTokens ?? 16_000,
        betas: ['server-side-fallback-2026-07-01', 'structured-outputs-2025-12-15'],
        fallbacks: 'default',
        system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: request.context, cache_control: { type: 'ephemeral' } },
              ...(request.images ?? []).map((image) => ({
                type: 'image' as const,
                source: { type: 'base64' as const, media_type: image.mime, data: Buffer.from(image.data).toString('base64') },
              })),
              { type: 'text', text: request.task },
            ],
          },
        ],
        output_config: { format, effort: this.#effort[request.purpose] },
      });
    } catch (error) {
      throw toModelError(error);
    }

    if (response.stop_reason === 'refusal') {
      throw new ModelError('refused', `Le modèle a décliné la demande (${response.stop_details?.category ?? 'sans catégorie'}).`);
    }
    if (response.stop_reason === 'max_tokens') throw new ModelError('truncated', 'Réponse coupée : limite de longueur atteinte.');
    const text = response.content.find((block) => block.type === 'text')?.text;
    let value: T;
    try {
      if (text === undefined) throw new Error('aucun texte');
      value = format.parse(text) as T;
    } catch (error) {
      throw new ModelError('invalid_output', 'Réponse illisible : elle ne respecte pas le format attendu.', { cause: error });
    }
    return {
      value,
      provider: this.provider,
      model: response.model,
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
      },
    };
  }
}

/** Erreurs du SDK → erreurs du domaine, de la plus précise à la plus générale. */
export function toModelError(error: unknown): ModelError {
  if (error instanceof ModelError) return error;
  if (error instanceof Anthropic.APIError && isSpendLimit(error)) {
    return new ModelError('quota', 'Plafond de dépenses du fournisseur d’IA atteint.', { cause: error, retryAfterMs: retryAfterMs(error) });
  }
  if (error instanceof Anthropic.RateLimitError) return new ModelError('unavailable', 'Limite de débit du fournisseur atteinte.', { cause: error, retryAfterMs: retryAfterMs(error) });
  if (error instanceof Anthropic.InternalServerError) return new ModelError('unavailable', 'Le fournisseur d’IA rencontre une erreur.', { cause: error, retryAfterMs: retryAfterMs(error) });
  if (error instanceof Anthropic.APIConnectionError) return new ModelError('unavailable', 'Fournisseur d’IA injoignable.', { cause: error });
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new ModelError('auth', 'Clé du fournisseur d’IA refusée.', { cause: error });
  }
  if (error instanceof Anthropic.APIError) {
    const status = error.status ?? 0;
    return new ModelError(status >= 500 || status === 408 || status === 409 ? 'unavailable' : 'rejected', `Requête refusée par le fournisseur d’IA (HTTP ${status}).`, { cause: error });
  }
  return new ModelError('unavailable', error instanceof Error ? error.message : 'Erreur inconnue du fournisseur d’IA.', { cause: error });
}

/**
 * Plafond du palier (429, `enforced_spend_limit_reached`) ou plafond fixé par l'éditeur dans
 * la console (400 sans code dédié : seul son message le distingue d'une requête invalide).
 */
function isSpendLimit(error: InstanceType<typeof Anthropic.APIError>): boolean {
  const body = (error.error ?? {}) as { error?: { message?: unknown; details?: { error_code?: unknown } } };
  if (body.error?.details?.error_code === 'enforced_spend_limit_reached') return true;
  const message = typeof body.error?.message === 'string' ? body.error.message : '';
  return error.status === 400 && /specified API usage limits/i.test(message);
}

function retryAfterMs(error: InstanceType<typeof Anthropic.APIError>): number | null {
  const seconds = Number(error.headers?.get('retry-after') ?? Number.NaN);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/**
 * Recette (docs/recette-integrations.md) : la clé est valable et le modèle configuré existe.
 * Lecture seule et gratuite : aucun message n'est envoyé au modèle.
 */
export async function verifyAnthropicModel(apiKey: string, model: string, client?: Anthropic): Promise<{ readonly id: string; readonly name: string }> {
  const info = await (client ?? new Anthropic({ apiKey, maxRetries: 1 })).models.retrieve(model);
  return { id: info.id, name: info.display_name };
}

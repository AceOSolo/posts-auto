/**
 * Connecteur OpenAI, API Images (VIS-05) : un fournisseur de la chaîne de générateurs.
 *
 * D'après la documentation (developers.openai.com, consultée le 04/12/2026) :
 * - POST https://api.openai.com/v1/images/generations, en-tête « Authorization: Bearer {clé} » ;
 * - corps : model, prompt, size (1024x1024, 1536x1024, 1024x1536), quality, n, output_format,
 *   output_compression, moderation ; réponse : data[0].b64_json (jamais d'adresse) ;
 * - modèles : gpt-image-2.6-flare (rapide) et gpt-image-2.6-sunburst (précision) ; gpt-image-1
 *   et gpt-image-1-mini sont arrêtés, gpt-image-2 le sera le 10/02/2027 ;
 * - erreurs : 401 clé refusée ; 429 avec le code credit_balance_exhausted, le type
 *   insufficient_quota ou un plafond de dépenses atteint : solde ; autre 429 : débit ;
 *   403 : pays non servi ou organisation non vérifiée.
 * Le prix d'une image dépend du modèle et de la qualité : il est réglé par OPENAI_IMAGE_COST_USD.
 */
import { type GeneratedImage, type ImageGenerator, type ImageRequest, ImageGenerationError, imagePrompt, normalizeImage } from './image-generator.ts';
import { nearestAspect } from './higgsfield.ts';

export const OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const OPENAI_DEFAULT_IMAGE_MODEL = 'gpt-image-2.6-flare';
export const OPENAI_IMAGE_QUALITIES = ['low', 'medium', 'high'] as const;
export type OpenAiImageQuality = (typeof OPENAI_IMAGE_QUALITIES)[number];

const SIZES: Readonly<Record<'1:1' | '3:2' | '2:3', string>> = { '1:1': '1024x1024', '3:2': '1536x1024', '2:3': '1024x1536' };

export interface OpenAiImageOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly quality?: OpenAiImageQuality;
  readonly baseUrl?: string;
  /** Coût d'une image en dollars, s'il est connu (GEN-11). */
  readonly costUsd?: number;
  readonly timeoutMs?: number;
  /** Pour les tests. */
  readonly fetch?: typeof fetch;
}

/** Codes et types d'erreur d'OpenAI qui veulent dire : plus de crédit, ou plafond de dépenses atteint. */
const BALANCE = /credit_balance_exhausted|insufficient_quota|billing_hard_limit|spend_limit_exceeded|usage_limit_exceeded/;

function httpError(status: number, raw: string): ImageGenerationError {
  let error: { code?: unknown; type?: unknown; message?: unknown } = {};
  try {
    error = ((JSON.parse(raw) as { error?: typeof error }).error ?? {}) as typeof error;
  } catch {
    // Corps illisible : seul le statut compte.
  }
  const code = `${typeof error.code === 'string' ? error.code : ''} ${typeof error.type === 'string' ? error.type : ''}`;
  const message = typeof error.message === 'string' ? error.message.slice(0, 200) : '';
  if (status === 401) return new ImageGenerationError('clé OpenAI refusée (HTTP 401)', false, 'auth');
  if (BALANCE.test(code)) return new ImageGenerationError(`solde OpenAI insuffisant ou plafond de dépenses atteint (${code.trim()})`, false, 'balance');
  if (status === 403) return new ImageGenerationError(`accès OpenAI refusé (HTTP 403) : ${message}`, false, 'auth');
  if (status === 400 && /moderation|content_policy|safety/i.test(`${code} ${message}`)) return new ImageGenerationError('image refusée par la modération d’OpenAI', false, 'moderation');
  if (status === 400 || status === 404 || status === 422) return new ImageGenerationError(`demande refusée par OpenAI (HTTP ${status}) : ${message}`, false, 'request');
  return new ImageGenerationError(`OpenAI indisponible (HTTP ${status})`, true);
}

export class OpenAiImageGenerator implements ImageGenerator {
  readonly provider = 'openai';
  readonly model: string;
  readonly #options: OpenAiImageOptions;
  readonly #fetch: typeof fetch;

  constructor(options: OpenAiImageOptions) {
    this.#options = options;
    this.model = options.model ?? OPENAI_DEFAULT_IMAGE_MODEL;
    this.#fetch = options.fetch ?? fetch;
  }

  async generate(request: ImageRequest): Promise<GeneratedImage> {
    const prompt = imagePrompt(request.subject);
    const size = SIZES[nearestAspect(request.width, request.height, ['1:1', '3:2', '2:3'] as const)];
    const base = (this.#options.baseUrl ?? OPENAI_BASE_URL).replace(/\/$/, '');
    const response = await this.#fetch(`${base}/images/generations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.#options.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ model: this.model, prompt, size, quality: this.#options.quality ?? 'medium', n: 1, output_format: 'jpeg', output_compression: 90, moderation: 'auto' }),
      // Une image peut demander plus d'une minute.
      signal: AbortSignal.timeout(this.#options.timeoutMs ?? 180_000),
    }).catch((error: unknown) => {
      throw new ImageGenerationError(`OpenAI injoignable (${error instanceof Error ? error.message : String(error)})`, true);
    });
    if (!response.ok) throw httpError(response.status, await response.text().catch(() => ''));
    const result = (await response.json().catch(() => null)) as { data?: { b64_json?: unknown }[] } | null;
    const encoded = result?.data?.[0]?.b64_json;
    if (typeof encoded !== 'string' || encoded.length === 0) throw new ImageGenerationError('réponse d’OpenAI sans image', true);
    const image = await normalizeImage(new Uint8Array(Buffer.from(encoded, 'base64')));
    return { ...image, provider: this.provider, model: this.model, prompt, costUsd: this.#options.costUsd ?? 0 };
  }
}

/**
 * Connecteur Black Forest Labs (FLUX), VIS-05 : un fournisseur de la chaîne de générateurs.
 *
 * D'après la documentation (docs.bfl.ai, consultée le 04/12/2026) :
 * - POST {base}/v1/{modèle}, en-tête « x-key » ; hébergement européen : api.eu.bfl.ai ;
 * - FLUX.2 [pro] (flux-2-pro, conseillé pour les photos réalistes) : prompt, width, height,
 *   output_format ; FLUX 3 Image (flux-3-image) : prompt, aspect_ratio, resolution ;
 * - réponse : { id, polling_url, cost } (coût en crédits, 1 crédit = 0,01 $) ; suivi : GET
 *   polling_url jusqu'à « Ready » (result.sample, adresse signée valable 10 minutes), ou
 *   « Request Moderated », « Content Moderated », « Error », « Task not found » ;
 * - erreurs : 402 crédits insuffisants, 403 clé refusée, 429 trop de demandes ;
 * - solde : GET {base}/v1/credits → { credits }.
 * Seules les adresses en bfl.ai sont suivies.
 */
import { type GeneratedImage, type ImageGenerator, type ImageRequest, ImageGenerationError, imagePrompt, normalizeImage } from './image-generator.ts';
import { nearestAspect } from './higgsfield.ts';

export const BFL_BASE_URL = 'https://api.eu.bfl.ai';
export const BFL_DEFAULT_MODEL = 'flux-2-pro';
/** Valeur d'un crédit en dollars. */
export const BFL_CREDIT_USD = 0.01;
const FLUX3_ASPECTS = ['21:9', '2:1', '16:9', '3:2', '7:5', '4:3', '5:4', '1:1', '4:5', '3:4', '5:7', '2:3', '9:16', '1:2', '9:21'] as const;
/** Environ un mégapixel : la taille d'une photo de post, au tarif le plus bas. */
const MAX_PIXELS = 1_048_576;

export interface BflOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly baseUrl?: string;
  /** Coût d'une image si l'API ne le donne pas (GEN-11). */
  readonly costUsd?: number;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  /** Pour les tests. */
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Dimensions demandées : proportions de la zone photo, un mégapixel au plus, multiples de 16. */
export function bflSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (width * height)));
  // La marge évite qu'un 1023,9999 de calcul ne devienne 1008.
  const round = (n: number) => Math.max(256, Math.floor((n * scale + 1e-6) / 16) * 16);
  return { width: round(width), height: round(height) };
}

const isBflUrl = (raw: unknown): raw is string => {
  if (typeof raw !== 'string') return false;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && (url.hostname === 'bfl.ai' || url.hostname.endsWith('.bfl.ai'));
  } catch {
    return false;
  }
};

function httpError(status: number, detail: string): ImageGenerationError {
  if (status === 401 || status === 403) return new ImageGenerationError(`clé Black Forest Labs refusée (HTTP ${status})`, false, 'auth');
  if (status === 402) return new ImageGenerationError('crédits Black Forest Labs insuffisants (HTTP 402)', false, 'balance');
  if (status === 400 || status === 404 || status === 422) return new ImageGenerationError(`demande refusée par Black Forest Labs (HTTP ${status}) : ${detail.slice(0, 200)}`, false, 'request');
  return new ImageGenerationError(`Black Forest Labs indisponible (HTTP ${status})`, true);
}

export class BflImageGenerator implements ImageGenerator {
  readonly provider = 'bfl';
  readonly model: string;
  readonly #options: BflOptions;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: BflOptions) {
    this.#options = options;
    this.model = options.model ?? BFL_DEFAULT_MODEL;
    this.#base = (options.baseUrl ?? BFL_BASE_URL).replace(/\/$/, '');
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async generate(request: ImageRequest): Promise<GeneratedImage> {
    const prompt = imagePrompt(request.subject);
    const body = this.model.startsWith('flux-3')
      ? { prompt, aspect_ratio: nearestAspect(request.width, request.height, FLUX3_ASPECTS), resolution: '1k' }
      : { prompt, ...bflSize(request.width, request.height), output_format: 'jpeg', safety_tolerance: 2 };
    const headers = { 'x-key': this.#options.apiKey, Accept: 'application/json' };

    const submitted = await this.#fetch(`${this.#base}/v1/${this.model}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    }).catch((error: unknown) => {
      throw new ImageGenerationError(`Black Forest Labs injoignable (${error instanceof Error ? error.message : String(error)})`, true);
    });
    if (!submitted.ok) throw httpError(submitted.status, await submitted.text().catch(() => ''));
    const handle = (await submitted.json().catch(() => ({}))) as { id?: unknown; polling_url?: unknown; cost?: unknown };
    if (typeof handle.id !== 'string') throw new ImageGenerationError('réponse de Black Forest Labs sans identifiant de demande', true);
    const pollingUrl = isBflUrl(handle.polling_url) ? handle.polling_url : `${this.#base}/v1/get_result?id=${encodeURIComponent(handle.id)}`;
    let credits = typeof handle.cost === 'number' && handle.cost >= 0 ? handle.cost : null;

    const deadline = Date.now() + (this.#options.timeoutMs ?? 180_000);
    let imageUrl: string | null = null;
    while (imageUrl === null) {
      const response = await this.#fetch(pollingUrl, { headers, signal: AbortSignal.timeout(30_000) }).catch(() => null);
      if (response !== null && !response.ok && response.status !== 429 && response.status < 500) throw httpError(response.status, await response.text().catch(() => ''));
      // Une tâche en échec peut répondre 503 avec son état dans le corps.
      const state = response === null ? null : ((await response.json().catch(() => null)) as { status?: unknown; result?: { sample?: unknown } | null; cost?: unknown } | null);
      if (typeof state?.cost === 'number' && state.cost >= 0) credits = state.cost;
      switch (state?.status) {
        case 'Ready': {
          const sample = state.result?.sample;
          if (!isBflUrl(sample)) throw new ImageGenerationError('image terminée sans adresse', true);
          imageUrl = sample;
          break;
        }
        case 'Request Moderated':
        case 'Content Moderated':
          throw new ImageGenerationError('image refusée par la modération de Black Forest Labs', false, 'moderation');
        case 'Error':
        case 'Failed':
        case 'No Card Generated':
        case 'Task not found':
          throw new ImageGenerationError(`génération échouée (${state.status})`, true);
        default:
          if (Date.now() >= deadline) throw new ImageGenerationError('génération trop longue : abandonnée', true);
          await this.#sleep(this.#options.pollIntervalMs ?? 1_500);
      }
    }

    // Adresse signée : la clé n'y est pas envoyée.
    const download = await this.#fetch(imageUrl, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
    if (download === null || !download.ok) throw new ImageGenerationError('téléchargement de l’image impossible', true);
    const image = await normalizeImage(new Uint8Array(await download.arrayBuffer()));
    const costUsd = credits === null ? (this.#options.costUsd ?? 0) : Math.round(credits * BFL_CREDIT_USD * 1_000_000) / 1_000_000;
    return { ...image, provider: this.provider, model: this.model, prompt, costUsd };
  }
}

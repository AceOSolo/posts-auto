/**
 * Connecteur Higgsfield (VIS-05, section 8.3) : images fixes seulement.
 *
 * D'après la documentation de l'API (docs.higgsfield.ai, consultée le 04/12/2026) :
 * - soumission : POST {base}/{modèle}, en-tête « Authorization: Key {id}:{secret} »,
 *   corps JSON propre au modèle (prompt, aspect_ratio…), en-tête Idempotency-Key ;
 * - réponse : { status: "queued", request_id, status_url, cancel_url } ;
 * - suivi : GET status_url jusqu'à « completed » (images[].url), ou « failed », « nsfw »
 *   (refusé par la modération), « canceled » ; les fichiers restent 7 jours ;
 * - erreurs : 401 clé refusée, 403 solde insuffisant (solde prépayé en dollars).
 *
 * L'image est téléchargée aussitôt et convertie en JPEG si son format n'est pas accepté
 * par LinkedIn. Le modèle par défaut est SOUL V2 (0,006 $ l'image en 1080p, estimation de
 * l'API le 04/12/2026, contre 0,188 $ pour SOUL Standard) ; les modèles SOUL reçoivent leurs
 * paramètres documentés, un autre modèle ne reçoit que prompt et aspect_ratio.
 */
import { randomUUID } from 'node:crypto';
import { type GeneratedImage, type ImageGenerator, type ImageRequest, ImageGenerationError, imagePrompt, normalizeImage } from './image-generator.ts';

export const HIGGSFIELD_BASE_URL = 'https://api.higgsfield.ai';
export const HIGGSFIELD_DEFAULT_MODEL = 'higgsfield-ai/soul/v2/standard';
/** Proportions acceptées par SOUL. */
export const HIGGSFIELD_ASPECTS = ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'] as const;

export interface HiggsfieldOptions {
  readonly keyId: string;
  readonly keySecret: string;
  readonly model?: string;
  readonly baseUrl?: string;
  /** Coût d'une image en dollars, s'il est connu (GEN-11). */
  readonly costUsd?: number;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  /** Pour les tests. */
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Proportion acceptée la plus proche de la zone photo du modèle. */
export function nearestAspect<T extends string>(width: number, height: number, aspects: readonly T[] = HIGGSFIELD_ASPECTS as unknown as readonly T[]): T {
  const target = Math.log(width / height);
  let best = aspects[0] as T;
  let distance = Number.POSITIVE_INFINITY;
  for (const aspect of aspects) {
    const [w, h] = aspect.split(':').map(Number) as [number, number];
    const d = Math.abs(Math.log(w / h) - target);
    if (d < distance) {
      distance = d;
      best = aspect;
    }
  }
  return best;
}

function httpError(status: number, detail: string): ImageGenerationError {
  if (status === 401) return new ImageGenerationError('clé Higgsfield refusée (HTTP 401)', false, 'auth');
  // 403 : solde du compte API insuffisant (docs.higgsfield.ai, « Errors », vérifié le 04/12/2026).
  if (status === 402 || status === 403) return new ImageGenerationError(`solde Higgsfield insuffisant (HTTP ${status})`, false, 'balance');
  if (status === 400 || status === 404 || status === 422) return new ImageGenerationError(`demande refusée par Higgsfield (HTTP ${status}) : ${detail.slice(0, 200)}`, false, 'request');
  return new ImageGenerationError(`Higgsfield indisponible (HTTP ${status})`, true);
}

export class HiggsfieldImageGenerator implements ImageGenerator {
  readonly provider = 'higgsfield';
  readonly model: string;
  readonly #options: HiggsfieldOptions;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: HiggsfieldOptions) {
    this.#options = options;
    this.model = options.model ?? HIGGSFIELD_DEFAULT_MODEL;
    this.#base = (options.baseUrl ?? HIGGSFIELD_BASE_URL).replace(/\/$/, '');
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  #headers(): Record<string, string> {
    return { Authorization: `Key ${this.#options.keyId}:${this.#options.keySecret}`, Accept: 'application/json' };
  }

  /** Seules les adresses de l'API sont suivies (pas d'adresse arbitraire renvoyée par une réponse). */
  #statusUrl(raw: unknown, requestId: string): string {
    if (typeof raw === 'string' && raw.startsWith(`${this.#base}/`)) return raw;
    return `${this.#base}/requests/${encodeURIComponent(requestId)}/status`;
  }

  async generate(request: ImageRequest): Promise<GeneratedImage> {
    const prompt = imagePrompt(request.subject);
    const aspect = nearestAspect(request.width, request.height);
    const body = this.model.startsWith('higgsfield-ai/soul')
      ? { prompt, aspect_ratio: aspect, resolution: '1080p', batch_size: 1, enhance_prompt: false }
      : { prompt, aspect_ratio: aspect };

    const submitted = await this.#fetch(`${this.#base}/${this.model}`, {
      method: 'POST',
      headers: { ...this.#headers(), 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    }).catch((error: unknown) => {
      throw new ImageGenerationError(`Higgsfield injoignable (${error instanceof Error ? error.message : String(error)})`, true);
    });
    if (!submitted.ok) throw httpError(submitted.status, await submitted.text().catch(() => ''));
    const handle = (await submitted.json()) as { request_id?: unknown; status_url?: unknown };
    if (typeof handle.request_id !== 'string') throw new ImageGenerationError('réponse de Higgsfield sans identifiant de demande', true);
    const statusUrl = this.#statusUrl(handle.status_url, handle.request_id);

    const deadline = Date.now() + (this.#options.timeoutMs ?? 180_000);
    let imageUrl: string | null = null;
    while (imageUrl === null) {
      const response = await this.#fetch(statusUrl, { headers: this.#headers(), signal: AbortSignal.timeout(30_000) }).catch(() => null);
      if (response !== null && !response.ok && response.status !== 429 && response.status < 500) throw httpError(response.status, await response.text().catch(() => ''));
      const state = response?.ok ? ((await response.json()) as { status?: unknown; images?: { url?: unknown }[]; error?: unknown }) : null;
      switch (state?.status) {
        case 'completed': {
          const url = state.images?.[0]?.url;
          if (typeof url !== 'string' || !url.startsWith('https://')) throw new ImageGenerationError('image terminée sans adresse', true);
          imageUrl = url;
          break;
        }
        case 'failed':
          throw new ImageGenerationError(`génération échouée${typeof state.error === 'string' ? ` : ${state.error.slice(0, 200)}` : ''}`, true);
        case 'nsfw':
          throw new ImageGenerationError('image refusée par la modération de Higgsfield', false, 'moderation');
        case 'canceled':
          throw new ImageGenerationError('génération annulée', true);
        default:
          if (Date.now() >= deadline) throw new ImageGenerationError('génération trop longue : abandonnée', true);
          await this.#sleep(this.#options.pollIntervalMs ?? 3_000);
      }
    }

    const download = await this.#fetch(imageUrl, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
    if (download === null || !download.ok) throw new ImageGenerationError('téléchargement de l’image impossible', true);
    const image = await normalizeImage(new Uint8Array(await download.arrayBuffer()));
    return { ...image, provider: this.provider, model: this.model, prompt, costUsd: this.#options.costUsd ?? 0 };
  }
}

/**
 * Débit vers le fournisseur d'IA, partagé par toutes les tâches du processus : plusieurs
 * clients sont rédigés en même temps sans dépasser les limites du compte.
 *
 * - au plus `maxConcurrent` appels simultanés, servis dans l'ordre d'arrivée ;
 * - au plus `maxPerMinute` appels démarrés sur 60 secondes glissantes ;
 * - quand le fournisseur demande d'attendre (`retry-after`), plus aucun appel ne part avant.
 */
import { type ModelCall, ModelError, type ModelResult, type TextModel } from './model.ts';

export const DEFAULT_MAX_CONCURRENT = 6;
export const DEFAULT_MAX_PER_MINUTE = 45;
const WINDOW_MS = 60_000;

export interface ThrottleOptions {
  readonly maxConcurrent?: number;
  readonly maxPerMinute?: number;
  /** Pour les tests. */
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export class ThrottledModel implements TextModel {
  readonly #inner: TextModel;
  readonly #maxConcurrent: number;
  readonly #maxPerMinute: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #waiting: (() => void)[] = [];
  #active = 0;
  #starts: number[] = [];
  #pausedUntil = 0;

  constructor(inner: TextModel, options: ThrottleOptions = {}) {
    this.#inner = inner;
    this.#maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.#maxPerMinute = Math.max(1, options.maxPerMinute ?? DEFAULT_MAX_PER_MINUTE);
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get provider(): string {
    return this.#inner.provider;
  }

  get model(): string {
    return this.#inner.model;
  }

  async call<T>(request: ModelCall<T>): Promise<ModelResult<T>> {
    await this.#acquire();
    try {
      await this.#waitForRate();
      return await this.#inner.call(request);
    } catch (error) {
      if (error instanceof ModelError && error.retryAfterMs !== null) {
        this.#pausedUntil = Math.max(this.#pausedUntil, this.#now() + error.retryAfterMs);
      }
      throw error;
    } finally {
      this.#release();
    }
  }

  async #acquire(): Promise<void> {
    if (this.#active < this.#maxConcurrent) {
      this.#active += 1;
      return;
    }
    // La place est transmise directement par #release : #active ne redescend pas entre-temps.
    await new Promise<void>((resolve) => this.#waiting.push(resolve));
  }

  #release(): void {
    const next = this.#waiting.shift();
    if (next === undefined) this.#active -= 1;
    else next();
  }

  async #waitForRate(): Promise<void> {
    for (;;) {
      const now = this.#now();
      if (now < this.#pausedUntil) {
        await this.#sleep(this.#pausedUntil - now);
        continue;
      }
      this.#starts = this.#starts.filter((at) => at > now - WINDOW_MS);
      if (this.#starts.length < this.#maxPerMinute) {
        this.#starts.push(now);
        return;
      }
      await this.#sleep((this.#starts[0] as number) + WINDOW_MS - now);
    }
  }
}

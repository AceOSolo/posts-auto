/**
 * Chaîne de générateurs d'images : aucun fournisseur n'est indispensable.
 *
 * Les fournisseurs sont essayés dans l'ordre réglé (IMAGE_MODE=higgsfield,openai,bfl) ; le
 * premier qui produit l'image la fournit, avec son propre coût (GEN-11). Un fournisseur qui
 * échoue est mis de côté un temps :
 * - clé refusée ou solde vide : aussitôt, pour `accountPauseMinutes` ;
 * - panne ou demande refusée : après `failuresBeforePause` échecs de suite, pour `pauseMinutes`.
 * Un refus de modération tient au sujet, pas au fournisseur : le suivant est essayé, sans
 * compter d'échec. Chaque mise de côté est signalée (`onIncident`) pour que l'éditeur
 * recharge un solde ou corrige une clé. Si tous sont de côté, tous sont tout de même essayés.
 */
import { type GeneratedImage, type ImageFailureCause, type ImageGenerator, type ImageRequest, ImageGenerationError } from './image-generator.ts';

export interface ImageProviderIncident {
  readonly provider: string;
  readonly reason: ImageFailureCause;
  readonly message: string;
  /** Fin de la mise de côté. */
  readonly pausedUntil: Date;
}

export interface ImageChainOptions {
  readonly clock?: () => Date;
  readonly failuresBeforePause?: number;
  readonly pauseMinutes?: number;
  readonly accountPauseMinutes?: number;
  readonly onIncident?: (incident: ImageProviderIncident) => void;
}

interface ProviderState {
  failures: number;
  pausedUntil: number;
}

export class ImageGeneratorChain implements ImageGenerator {
  readonly provider: string;
  readonly generators: readonly ImageGenerator[];
  readonly #options: ImageChainOptions;
  readonly #clock: () => Date;
  readonly #states: Map<ImageGenerator, ProviderState>;

  constructor(generators: readonly ImageGenerator[], options: ImageChainOptions = {}) {
    if (generators.length === 0) throw new Error('Chaîne de générateurs vide.');
    this.generators = generators;
    this.provider = generators.map((g) => g.provider).join(' > ');
    this.#options = options;
    this.#clock = options.clock ?? (() => new Date());
    this.#states = new Map(generators.map((g) => [g, { failures: 0, pausedUntil: 0 }]));
  }

  /** Fournisseurs mis de côté en ce moment, avec la fin de leur mise de côté. */
  paused(now: Date = this.#clock()): readonly { readonly provider: string; readonly until: Date }[] {
    return this.generators.flatMap((g) => {
      const until = (this.#states.get(g) as ProviderState).pausedUntil;
      return until > now.getTime() ? [{ provider: g.provider, until: new Date(until) }] : [];
    });
  }

  async generate(request: ImageRequest): Promise<GeneratedImage> {
    const now = this.#clock().getTime();
    const ready = this.generators.filter((g) => (this.#states.get(g) as ProviderState).pausedUntil <= now);
    const order = ready.length > 0 ? ready : this.generators;
    const errors: ImageGenerationError[] = [];
    for (const generator of order) {
      const state = this.#states.get(generator) as ProviderState;
      try {
        const image = await generator.generate(request);
        state.failures = 0;
        state.pausedUntil = 0;
        return image;
      } catch (error) {
        const failure = error instanceof ImageGenerationError ? error : new ImageGenerationError(error instanceof Error ? error.message : String(error), true);
        errors.push(new ImageGenerationError(`${generator.provider} : ${failure.message}`, failure.retryable, failure.reason));
        if (failure.reason !== 'moderation') this.#recordFailure(generator, state, failure);
      }
    }
    if (errors.length === 1) throw errors[0];
    throw new ImageGenerationError(
      `aucun générateur n’a produit l’image (${errors.map((e) => e.message).join(' ; ')})`,
      errors.some((e) => e.retryable),
      errors.every((e) => e.reason === 'moderation') ? 'moderation' : 'unavailable',
    );
  }

  #recordFailure(generator: ImageGenerator, state: ProviderState, failure: ImageGenerationError): void {
    const accountProblem = failure.reason === 'auth' || failure.reason === 'balance';
    state.failures += 1;
    if (!accountProblem && state.failures < (this.#options.failuresBeforePause ?? 3)) return;
    const minutes = accountProblem ? (this.#options.accountPauseMinutes ?? 30) : (this.#options.pauseMinutes ?? 10);
    state.failures = 0;
    state.pausedUntil = this.#clock().getTime() + minutes * 60_000;
    this.#options.onIncident?.({ provider: generator.provider, reason: failure.reason, message: failure.message, pausedUntil: new Date(state.pausedUntil) });
  }
}

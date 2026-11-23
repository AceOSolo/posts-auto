/**
 * Lancement des rédactions sans attente : une passe courte, toutes les quelques secondes,
 * démarre le travail dû dans les places libres et rend la main aussitôt. Une rédaction de
 * plusieurs minutes ne retarde donc ni la suivante ni un nouveau client.
 *
 * La concurrence est bornée ici (espaces menés de front) et dans le modèle (appels à l'IA,
 * ThrottledModel). Un même travail n'est jamais lancé deux fois : la clé en cours est
 * écartée, et les baux en base protègent en cas de plusieurs processus.
 */

export interface DispatchedWork<T> {
  /** Identifie le travail (un espace, une demande). */
  readonly key: string;
  run(): Promise<T>;
}

export class BoundedDispatcher<T> {
  readonly #limit: number;
  readonly #claim: (free: number, running: ReadonlySet<string>) => Promise<readonly DispatchedWork<T>[]>;
  readonly #onError: (key: string, error: unknown) => void;
  readonly #inFlight = new Map<string, Promise<void>>();
  readonly #results: T[] = [];

  constructor(options: {
    readonly limit: number;
    /** Choisit au plus `free` travaux dus, hors de ceux en cours. */
    readonly claim: (free: number, running: ReadonlySet<string>) => Promise<readonly DispatchedWork<T>[]>;
    readonly onError?: (key: string, error: unknown) => void;
  }) {
    this.#limit = Math.max(1, options.limit);
    this.#claim = options.claim;
    this.#onError = options.onError ?? (() => {});
  }

  get running(): number {
    return this.#inFlight.size;
  }

  /** Démarre ce qui est dû dans les places libres, sans attendre la fin. */
  async tick(): Promise<{ started: string[] }> {
    const free = this.#limit - this.#inFlight.size;
    if (free <= 0) return { started: [] };
    const work = await this.#claim(free, new Set(this.#inFlight.keys()));
    const started: string[] = [];
    for (const item of work.slice(0, free)) {
      if (this.#inFlight.has(item.key)) continue;
      const pass = item
        .run()
        .then((result) => {
          this.#results.push(result);
        })
        .catch((error: unknown) => this.#onError(item.key, error))
        .finally(() => this.#inFlight.delete(item.key));
      this.#inFlight.set(item.key, pass);
      started.push(item.key);
    }
    return { started };
  }

  /** Attend la fin de tout ce qui est en cours (arrêt du processus, tests) et rend les résultats. */
  async drain(): Promise<T[]> {
    while (this.#inFlight.size > 0) await Promise.all(this.#inFlight.values());
    return this.#results.splice(0);
  }
}

/** Exécute chaque groupe l'un après l'autre en interne, `limit` groupes à la fois. */
export async function runGrouped<T>(groups: readonly (readonly T[])[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, groups.length)) }, async () => {
    while (next < groups.length) {
      const group = groups[next] as readonly T[];
      next += 1;
      for (const item of group) await work(item);
    }
  });
  await Promise.all(runners);
}

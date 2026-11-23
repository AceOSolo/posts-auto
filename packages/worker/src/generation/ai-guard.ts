/**
 * Garde des appels à l'IA, partagée par toutes les tâches de fond. Quand le fournisseur
 * répond « plafond de dépenses atteint » ou « clé refusée » :
 * - la suspension est enregistrée en base : les écrans disent que la rédaction est retardée ;
 * - plus aucun appel ne part jusqu'à sa fin (un essai toutes les 30 minutes vérifie la levée) ;
 * - l'éditeur est alerté, au plus une fois par jour.
 * Les tâches gardent leurs demandes : aucune n'est marquée en échec à cause de la suspension.
 */
import { type ModelCall, ModelError, type ModelResult, type TextModel } from '@posts-auto/ai';
import { type Database, type Tx, asSystem } from '@posts-auto/db';
import { AI_HOLD_MINUTES, type AiHold, type AiHoldReason, placeAiHold, readAiHold } from '@posts-auto/services';

export interface AiGuardOptions {
  readonly clock?: () => Date;
  /** Journal de l'alerte (en plus de la notification aux administrateurs de la plateforme). */
  readonly onHold?: (hold: { readonly reason: AiHoldReason; readonly until: Date; readonly detail: string }) => void;
}

/** Une tâche d'IA doit-elle attendre ? */
export async function activeAiHold(db: Database, now: Date): Promise<AiHold | null> {
  return asSystem(db, (trx) => readAiHold(trx, now));
}

async function alertEditor(trx: Tx, reason: AiHoldReason, now: Date): Promise<void> {
  const admins = await trx.selectFrom('platform_admins').select('user_id').execute();
  if (admins.length === 0) return;
  const payload = JSON.stringify({ reason });
  await trx
    .insertInto('notifications')
    .values(admins.flatMap((a) => (['email', 'in_app'] as const).map((channel) => ({ user_id: a.user_id, workspace_id: null, kind: 'ia_suspendue', channel, payload, created_at: now }))))
    .execute();
}

/** Enregistre la suspension et prévient l'éditeur si ce n'est pas déjà fait. */
export async function suspendAiTasks(db: Database, error: ModelError, now: Date, onHold?: AiGuardOptions['onHold']): Promise<Date> {
  const reason: AiHoldReason = error.code === 'auth' ? 'auth' : 'quota';
  const until = new Date(now.getTime() + Math.max(error.retryAfterMs ?? 0, AI_HOLD_MINUTES * 60_000));
  await asSystem(db, async (trx) => {
    const { alert } = await placeAiHold(trx, { reason, detail: error.message, until }, now);
    if (alert) await alertEditor(trx, reason, now);
  });
  onHold?.({ reason, until, detail: error.message });
  return until;
}

export class GuardedModel implements TextModel {
  readonly #inner: TextModel;
  readonly #db: Database;
  readonly #clock: () => Date;
  readonly #onHold: AiGuardOptions['onHold'];
  #heldUntil = 0;
  #heldCode: 'quota' | 'auth' = 'quota';

  constructor(inner: TextModel, db: Database, options: AiGuardOptions = {}) {
    this.#inner = inner;
    this.#db = db;
    this.#clock = options.clock ?? (() => new Date());
    this.#onHold = options.onHold;
  }

  get provider(): string {
    return this.#inner.provider;
  }

  get model(): string {
    return this.#inner.model;
  }

  async call<T>(request: ModelCall<T>): Promise<ModelResult<T>> {
    if (this.#clock().getTime() < this.#heldUntil) throw new ModelError(this.#heldCode, 'Service d’IA suspendu.');
    try {
      return await this.#inner.call(request);
    } catch (error) {
      if (error instanceof ModelError && error.suspendsTasks) {
        this.#heldCode = error.code === 'auth' ? 'auth' : 'quota';
        this.#heldUntil = (await suspendAiTasks(this.#db, error, this.#clock(), this.#onHold)).getTime();
      }
      throw error;
    }
  }
}

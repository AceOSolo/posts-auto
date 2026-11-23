/**
 * Suspension des tâches d'IA : plafond de dépenses atteint ou clé refusée chez le fournisseur.
 * Tant qu'elle court, aucune tâche n'appelle l'IA et aucune demande n'est marquée en échec :
 * tout repart seul à sa levée. L'éditeur est alerté, au plus une fois par jour.
 */
import type { Tx } from '@posts-auto/db';

export type AiHoldReason = 'quota' | 'auth';

export interface AiHold {
  readonly reason: AiHoldReason;
  readonly until: Date;
}

/** Sans date donnée par le fournisseur, un seul essai toutes les 30 minutes vérifie la levée. */
export const AI_HOLD_MINUTES = 30;
export const AI_HOLD_ALERT_HOURS = 24;

export async function readAiHold(trx: Tx, now: Date): Promise<AiHold | null> {
  const row = await trx.selectFrom('ai_service_hold').select(['reason', 'until']).where('until', '>', now).executeTakeFirst();
  return row === undefined ? null : { reason: row.reason as AiHoldReason, until: row.until };
}

/** Pose ou prolonge la suspension ; `alert` : l'éditeur doit être prévenu maintenant. */
export async function placeAiHold(trx: Tx, hold: { readonly reason: AiHoldReason; readonly detail: string; readonly until: Date }, now: Date): Promise<{ readonly alert: boolean }> {
  const detail = hold.detail.slice(0, 500);
  // La ligne existe avant le verrou : deux tâches qui échouent ensemble n'alertent qu'une fois.
  await trx
    .insertInto('ai_service_hold')
    .values({ id: 1, reason: hold.reason, detail, since: now, until: hold.until, alerted_at: null })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  const current = await trx.selectFrom('ai_service_hold').select(['since', 'until', 'alerted_at']).forUpdate().executeTakeFirstOrThrow();
  const alert = current.alerted_at === null || now.getTime() - current.alerted_at.getTime() >= AI_HOLD_ALERT_HOURS * 3_600_000;
  const since = current.until.getTime() > now.getTime() ? current.since : now;
  const until = current.until.getTime() > hold.until.getTime() ? current.until : hold.until;
  await trx
    .updateTable('ai_service_hold')
    .set({ reason: hold.reason, detail, since, until, alerted_at: alert ? now : current.alerted_at })
    .execute();
  return { alert };
}

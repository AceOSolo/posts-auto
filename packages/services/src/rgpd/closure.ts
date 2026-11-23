/**
 * Règle commune à la facturation et à l'effacement : un client qui paie n'est jamais supprimé.
 *
 * - Un abonnement qui continue (aucune fin programmée) annule toute fermeture en cours et rouvre
 *   l'organisation, quel que soit le chemin : souscription, reprise au portail, webhook, ou
 *   constat au moment de purger.
 * - Un abonnement résilié à l'échéance mais pas encore terminé retient la suppression jusqu'à la
 *   fin de la période payée.
 * - Les deux côtés prennent le verrou de l'organisation : un événement de paiement et une purge ne
 *   peuvent pas se croiser.
 */
import type { Tx } from '@posts-auto/db';

export interface SubscriptionFacts {
  readonly status: string;
  readonly cancelAtPeriodEnd: boolean;
  readonly currentPeriodEnd: Date;
}

const RUNNING = ['active', 'past_due', 'unpaid'] as const;
const isRunning = (status: string) => (RUNNING as readonly string[]).includes(status);

/** Durée pendant laquelle un paiement commencé retient une suppression. */
export const PAYMENT_PENDING_HOURS = 48;
export const paymentPendingUntil = (now: Date) => new Date(now.getTime() + PAYMENT_PENDING_HOURS * 3_600_000);

/** L'abonnement court sans fin programmée : le client reste client. */
export const subscriptionContinues = (sub: SubscriptionFacts | null): boolean => sub !== null && isRunning(sub.status) && !sub.cancelAtPeriodEnd;

/** Résilié à l'échéance et encore en cours : date de fin de la période payée, sinon null. */
export const subscriptionRunsUntil = (sub: SubscriptionFacts | null, now: Date): Date | null =>
  sub !== null && isRunning(sub.status) && sub.cancelAtPeriodEnd && sub.currentPeriodEnd.getTime() > now.getTime() ? sub.currentPeriodEnd : null;

/** État de l'organisation qui correspond à l'abonnement, une fois la fermeture levée. */
export const orgStatusForSubscription = (status: string): 'active' | 'past_due' | 'suspended' => (status === 'past_due' ? 'past_due' : status === 'unpaid' ? 'suspended' : 'active');

/** Propriétaires de l'organisation ; à défaut, ses administrateurs. */
export async function orgRecipients(trx: Tx, orgId: string): Promise<string[]> {
  const owners = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', orgId).where('role', '=', 'owner').execute();
  if (owners.length > 0) return owners.map((o) => o.user_id);
  const admins = await trx.selectFrom('workspace_members as m').innerJoin('workspaces as w', 'w.id', 'm.workspace_id').select('m.user_id').distinct().where('w.org_id', '=', orgId).where('m.role', '=', 'admin').execute();
  return admins.map((a) => a.user_id);
}

export const firstWorkspace = async (trx: Tx, orgId: string) => (await trx.selectFrom('workspaces').select('id').where('org_id', '=', orgId).orderBy('created_at').executeTakeFirst())?.id ?? null;

/**
 * Lève une fermeture demandée parce que l'abonnement continue : l'organisation repart, ses
 * propriétaires sont prévenus, et le journal garde la trace. À appeler sous le verrou de l'organisation.
 */
export async function liftOrgClosure(trx: Tx, orgId: string, status: 'active' | 'past_due' | 'suspended', now: Date): Promise<void> {
  const org = await trx.selectFrom('organizations').select('name').where('id', '=', orgId).executeTakeFirstOrThrow();
  await trx
    .updateTable('organizations')
    .set({ erasure_due_at: null, erasure_reason: null, erasure_notices: [], erasure_last_notice_at: null, closure_requested_by: null, closure_previous_status: null, status })
    .where('id', '=', orgId)
    .execute();
  const workspaceId = await firstWorkspace(trx, orgId);
  const recipients = await orgRecipients(trx, orgId);
  if (recipients.length > 0) {
    const payload = JSON.stringify({ name: org.name, ...(workspaceId !== null && { workspaceId }) });
    await trx
      .insertInto('notifications')
      .values(recipients.flatMap((userId) => (['email', 'in_app'] as const).map((channel) => ({ user_id: userId, workspace_id: workspaceId, kind: 'fermeture_levee', channel, payload, created_at: now }))))
      .execute();
  }
  await trx
    .insertInto('audit_log')
    .values({ org_id: orgId, workspace_id: workspaceId, actor_kind: 'system', action: 'organisation.fermeture_levee', entity: 'organization', entity_id: orgId, details: JSON.stringify({ cause: 'abonnement_actif' }), at: now })
    .execute();
}

/** Alerte l'éditeur (e-mail et application). Sans administrateur en base, le journal du serveur la garde. */
export async function alertEditor(trx: Tx, kind: 'paiement_orphelin' | 'purge_reportee', payload: Record<string, unknown>, now: Date): Promise<void> {
  console.error(`Alerte éditeur (${kind})`, JSON.stringify(payload));
  const admins = await trx.selectFrom('platform_admins').select('user_id').execute();
  if (admins.length === 0) return;
  const body = JSON.stringify(payload);
  await trx
    .insertInto('notifications')
    .values(admins.flatMap((a) => (['email', 'in_app'] as const).map((channel) => ({ user_id: a.user_id, workspace_id: null, kind, channel, payload: body, created_at: now }))))
    .execute();
}

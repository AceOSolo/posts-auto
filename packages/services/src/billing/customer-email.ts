/**
 * L'adresse du client chez Stripe suit celle du propriétaire de l'organisation.
 *
 * Le changement (nouvelle adresse, nouveau propriétaire) note l'adresse à transmettre dans sa
 * propre transaction ; l'envoi à Stripe se fait ensuite, hors transaction. S'il échoue, l'adresse
 * reste notée et la tâche de facturation la renvoie à son prochain passage.
 */
import { type Database, type Tx, asSystem } from '@posts-auto/db';
import type { BillingProvider } from './stripe.ts';

/** Note l'adresse du propriétaire à transmettre à Stripe, pour une organisation déjà cliente. */
export async function queueBillingEmail(trx: Tx, orgId: string): Promise<void> {
  const owner = await trx
    .selectFrom('org_members as m')
    .innerJoin('users as u', 'u.id', 'm.user_id')
    .select('u.email')
    .where('m.org_id', '=', orgId)
    .where('m.role', '=', 'owner')
    .orderBy('m.created_at')
    .orderBy('m.user_id')
    .limit(1)
    .executeTakeFirst();
  if (owner === undefined) return;
  await trx.updateTable('organizations').set({ stripe_email_pending: owner.email }).where('id', '=', orgId).where('stripe_customer_id', 'is not', null).execute();
}

/** Après un changement d'adresse : chaque organisation dont la personne est propriétaire. */
export async function queueBillingEmailsOfOwner(trx: Tx, userId: string): Promise<void> {
  const owned = await trx.selectFrom('org_members').select('org_id').where('user_id', '=', userId).where('role', '=', 'owner').execute();
  for (const { org_id: orgId } of owned) await queueBillingEmail(trx, orgId);
}

/** Transmet à Stripe les adresses en attente ; une panne n'en bloque pas une autre. */
export async function syncBillingEmails(db: Database, provider: BillingProvider): Promise<{ readonly updated: readonly string[]; readonly failed: readonly string[] }> {
  const pending = await asSystem(db, (trx) =>
    trx.selectFrom('organizations').select(['id', 'stripe_customer_id', 'stripe_email_pending']).where('stripe_email_pending', 'is not', null).where('stripe_customer_id', 'is not', null).execute(),
  );
  const updated: string[] = [];
  const failed: string[] = [];
  for (const org of pending) {
    const email = org.stripe_email_pending as string;
    try {
      await provider.updateCustomerEmail({ customerId: org.stripe_customer_id as string, email });
    } catch (error) {
      failed.push(org.id);
      console.error(`Adresse Stripe non mise à jour pour ${org.id}`, error instanceof Error ? error.message : error);
      continue;
    }
    // Une adresse notée entre-temps reste à transmettre.
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ stripe_email_pending: null }).where('id', '=', org.id).where('stripe_email_pending', '=', email).execute());
    updated.push(org.id);
  }
  return { updated, failed };
}

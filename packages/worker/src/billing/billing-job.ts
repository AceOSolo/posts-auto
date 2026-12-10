/**
 * Facturation, toutes les heures (FAC-02, FAC-04, FAC-06) :
 *
 * 1. quantité facturée = comptes actifs, transmise à Stripe (ajout au prorata) ;
 * 2. relances d'impayé à J+3 et J+7, suspension à J+14 (propriétaires de l'organisation) ;
 * 3. fin d'essai annoncée trois jours avant, la veille et le jour même (propriétaires) ;
 *    pendant l'essai, relances selon ce que fait le client (M9 : démarrage, connexion, premier post, équipe) ;
 * 4. alerte à 80 % et à 100 % du quota du mois (administrateurs et propriétaires) ;
 * 5. effacement des données aux durées publiées (résiliation, essai, impayé) et à la demande,
 *    avec préavis, médias compris (rgpd/erasure.ts) ; un client qui paie n'est jamais supprimé ;
 * 6. double authentification : rappels par e-mail avant l'échéance (auth/totp.ts) ;
 * 7. parrainage (M15) : qualification au premier paiement, mois offert crédité dans Stripe.
 *
 * Sans fournisseur de paiement configuré, l'étape 1 et le crédit des mois offerts sont sautés ; le reste tourne quand même.
 */
import { type Database, asSystem } from '@posts-auto/db';
import { type BillingProvider, creditReferrals, dueDunningNotices, dueMfaReminders, dueTrialNudges, dueTrialReminders, qualifyReferrals, dueUsageAlerts, purgeMcpAuthorizations, runErasureTick, syncBillingEmails, syncSubscriptionQuantities } from '@posts-auto/services';
import type { MediaStore } from '../media/media-store.ts';
import { notify } from '../notifications/recipients.ts';

export interface BillingJobDeps {
  readonly db: Database;
  readonly provider: BillingProvider | null;
  readonly media: MediaStore;
  readonly clock?: () => Date;
}

export interface BillingJobReport {
  readonly quantities: number;
  readonly dunning: number;
  readonly trialReminders: number;
  readonly trialNudges: number;
  readonly usageAlerts: number;
  readonly purged: readonly string[];
}

export async function runBillingTick(deps: BillingJobDeps): Promise<BillingJobReport> {
  const now = (deps.clock ?? (() => new Date()))();
  const { db } = deps;
  const quantities = deps.provider === null ? { updated: [] } : await syncSubscriptionQuantities(db, deps.provider, now);
  // Adresse du client chez Stripe : reprend ce qu'un changement n'a pas pu transmettre.
  if (deps.provider !== null) await syncBillingEmails(db, deps.provider);

  const dunning = await dueDunningNotices(db, now);
  for (const notice of dunning) {
    await asSystem(db, async (trx) => {
      const first = await trx.selectFrom('workspaces').select('id').where('org_id', '=', notice.orgId).orderBy('created_at').executeTakeFirst();
      if (first !== undefined) await notify(trx, notice.ownerIds, first.id, 'impaye', { step: notice.step, workspaceId: first.id }, ['email', 'in_app']);
    });
  }

  const trialReminders = await dueTrialReminders(db, now);
  for (const reminder of trialReminders) {
    await asSystem(db, async (trx) => {
      const first = await trx.selectFrom('workspaces').select('id').where('org_id', '=', reminder.orgId).orderBy('created_at').executeTakeFirst();
      if (first !== undefined) await notify(trx, reminder.ownerIds, first.id, 'fin_essai', { step: reminder.step, endsAt: reminder.endsAt.toISOString(), workspaceId: first.id }, ['email', 'in_app']);
    });
  }

  // M9 : par e-mail seulement ; le client règle ces conseils comme les autres e-mails (NOT-01).
  const nudges = await dueTrialNudges(db, now);
  for (const nudge of nudges) {
    await asSystem(db, (trx) => notify(trx, nudge.ownerIds, nudge.workspaceId, 'essai_relance', { step: nudge.step, workspaceId: nudge.workspaceId, postUrl: nudge.postUrl, hasWebsite: nudge.hasWebsite, samples: nudge.samples }, ['email']));
  }

  // M15 : un parrainage est qualifié au premier paiement de l'organisation parrainée, puis le mois
  // offert est crédité dans Stripe à chacun dès qu'il a un abonnement actif.
  await qualifyReferrals(db, now);
  if (deps.provider !== null) await creditReferrals(db, deps.provider, now);

  const alerts = await dueUsageAlerts(db, now);
  for (const alert of alerts) {
    await asSystem(db, (trx) =>
      notify(
        trx,
        alert.recipientIds,
        alert.workspaceId,
        'quota_alerte',
        { kind: alert.kind, used: alert.used, limit: alert.limit, workspaceId: alert.workspaceId, workspaceName: alert.workspaceName, packs: alert.overagePolicy === 'packs' },
        ['email', 'in_app'],
      ),
    );
  }

  await dueMfaReminders(db, now);

  const erasure = await runErasureTick(db, now, deps.provider);
  for (const key of erasure.storageKeys) await deps.media.remove(key).catch(() => undefined);

  return { quantities: quantities.updated.length, dunning: dunning.length, trialReminders: trialReminders.length, trialNudges: nudges.length, usageAlerts: alerts.length, purged: erasure.purgedOrganizations };
}

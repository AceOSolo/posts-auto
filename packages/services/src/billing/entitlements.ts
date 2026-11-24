/**
 * Droits par formule : ce que la grille tarifaire vend est ce que le service applique.
 *
 * - pilote et essai : tout est ouvert (l'essai sert à découvrir le produit) ;
 * - abonné : les fonctions de sa formule (`plans.features`), impayé en cours compris ;
 * - essai terminé, abonnement résilié ou suspendu : aucune fonction réservée.
 */
import type { Tx } from '@posts-auto/db';
import { RefusedError } from '../errors.ts';
import { FEATURE_BY_AGENCY, allowanceForWorkspace, isAgencyContactOfOrg } from './allowance.ts';

export const PLAN_FEATURES = ['canva', 'sources', 'statistiques', 'espaces_illimites', 'rapports'] as const;
export type PlanFeature = (typeof PLAN_FEATURES)[number];

const FEATURE_REFUSALS: Record<PlanFeature, string> = {
  canva: 'Les modèles Canva ne font pas partie de votre formule.',
  sources: 'Les sources de veille ne font pas partie de votre formule.',
  statistiques: 'Les statistiques LinkedIn ne font pas partie de votre formule.',
  espaces_illimites: 'Les espaces clients illimités ne font pas partie de votre formule.',
  rapports: 'Le rapport mensuel ne fait pas partie de votre formule.',
};

export async function workspaceFeatures(trx: Tx, workspaceId: string, now: Date): Promise<ReadonlySet<PlanFeature>> {
  const allowance = await allowanceForWorkspace(trx, workspaceId, now);
  if (allowance.mode === 'pilot' || allowance.mode === 'trial') return new Set(PLAN_FEATURES);
  if (allowance.mode !== 'subscribed' || allowance.planKey === null) return new Set();
  const plan = await trx.selectFrom('plans').select('features').where('key', '=', allowance.planKey).executeTakeFirstOrThrow();
  return new Set(plan.features.filter((f): f is PlanFeature => (PLAN_FEATURES as readonly string[]).includes(f)));
}

export async function hasPlanFeature(trx: Tx, workspaceId: string, feature: PlanFeature, now: Date): Promise<boolean> {
  return (await workspaceFeatures(trx, workspaceId, now)).has(feature);
}

/** Refuse l'action si la formule de l'espace ne comprend pas cette fonction, sans parler de formule au client d'une agence. */
export async function requirePlanFeature(trx: Tx, userId: string, workspaceId: string, feature: PlanFeature, now: Date): Promise<void> {
  if (!(await hasPlanFeature(trx, workspaceId, feature, now))) {
    const { org_id: orgId } = await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow();
    if (await isAgencyContactOfOrg(trx, userId, orgId)) throw new RefusedError('fonction_par_agence', FEATURE_BY_AGENCY);
    throw new RefusedError('formule_insuffisante', `${FEATURE_REFUSALS[feature]} Changez de formule depuis la page Abonnement.`);
  }
}

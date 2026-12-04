/**
 * Avis du client à 30 jours (chantier M8, docs/cadrage/02-ce-qui-manque.md) : « Recommanderiez-vous
 * Rostra à une autre entreprise ? », de 0 à 10, avec un commentaire facultatif.
 *
 * Demandé au propriétaire d'une organisation qui a au moins 30 jours, au plus une fois tous les
 * 90 jours (« Plus tard » compte comme une demande). Score NPS : part des 9-10 moins part des 0-6.
 */
import { type Database, asSystem } from '@posts-auto/db';
import { cleanText } from '../audit.ts';
import { RefusedError } from '../errors.ts';
import { requirePlatformAdmin } from './platform.ts';

export const NPS_AFTER_DAYS = 30;
export const NPS_EVERY_DAYS = 90;

async function ownedOrg(db: Database, userId: string): Promise<{ id: string; created_at: Date } | undefined> {
  return asSystem(db, (trx) =>
    trx
      .selectFrom('org_members as m')
      .innerJoin('organizations as o', 'o.id', 'm.org_id')
      .select(['o.id', 'o.created_at'])
      .where('m.user_id', '=', userId)
      .where('m.role', '=', 'owner')
      .where('o.status', '=', 'active')
      .orderBy('o.created_at')
      .executeTakeFirst(),
  );
}

/** Faut-il poser la question à cette personne aujourd'hui ? */
export async function npsDue(db: Database, userId: string, now: Date): Promise<boolean> {
  const org = await ownedOrg(db, userId);
  if (org === undefined || now.getTime() - org.created_at.getTime() < NPS_AFTER_DAYS * 86_400_000) return false;
  const recent = await asSystem(db, (trx) =>
    trx.selectFrom('nps_responses').select('id').where('org_id', '=', org.id).where('created_at', '>', new Date(now.getTime() - NPS_EVERY_DAYS * 86_400_000)).executeTakeFirst(),
  );
  return recent === undefined;
}

/** Réponse (score de 0 à 10) ou « Plus tard » (score null). */
export async function recordNps(db: Database, userId: string, score: number | null, comment: string | null, now: Date): Promise<void> {
  if (score !== null && (!Number.isInteger(score) || score < 0 || score > 10)) throw new RefusedError('note_invalide', 'Choisissez une note de 0 à 10.');
  const org = await ownedOrg(db, userId);
  if (org === undefined) throw new RefusedError('avis_non_demande', 'Cet avis est demandé au propriétaire de l’organisation.');
  await asSystem(db, (trx) => trx.insertInto('nps_responses').values({ org_id: org.id, user_id: userId, score, comment: score === null ? null : cleanText(comment, 1000), created_at: now }).execute());
}

export interface NpsSummary {
  readonly responses: number;
  /** Score NPS de −100 à 100 ; null sans réponse. */
  readonly score: number | null;
  readonly comments: readonly { readonly score: number; readonly comment: string; readonly at: Date }[];
}

export function npsScore(scores: readonly number[]): number | null {
  if (scores.length === 0) return null;
  const promoters = scores.filter((s) => s >= 9).length;
  const detractors = scores.filter((s) => s <= 6).length;
  return Math.round(((promoters - detractors) / scores.length) * 100);
}

/** Back-office : avis des 12 derniers mois. */
export async function npsSummary(db: Database, adminId: string, now: Date): Promise<NpsSummary> {
  await requirePlatformAdmin(db, adminId);
  const rows = await asSystem(db, (trx) =>
    trx
      .selectFrom('nps_responses')
      .select(['score', 'comment', 'created_at'])
      .where('score', 'is not', null)
      .where('created_at', '>', new Date(now.getTime() - 365 * 86_400_000))
      .orderBy('created_at', 'desc')
      .execute(),
  );
  const scores = rows.map((r) => r.score as number);
  return {
    responses: scores.length,
    score: npsScore(scores),
    comments: rows.filter((r) => r.comment !== null).slice(0, 10).map((r) => ({ score: r.score as number, comment: r.comment as string, at: r.created_at })),
  };
}

/**
 * Garde-fous d'envoi, côté serveur.
 *
 * - `once` : un formulaire porte un jeton à usage unique ; le même envoi (même jeton, même
 *   contenu) ne produit son effet qu'une fois, dans la transaction de l'action. Un second
 *   envoi simultané attend la fin du premier : s'il a échoué, c'est le second qui agit.
 * - `withActionLock` : un appel coûteux (IA) n'est pas lancé deux fois en parallèle.
 */
import { createHash } from 'node:crypto';
import { addMinutes } from '@posts-auto/core';
import { type Database, type Tx, asSystem } from '@posts-auto/db';
import { RefusedError } from './errors.ts';

/** Nom du champ caché qui porte le jeton d'envoi dans les formulaires. */
export const SUBMIT_TOKEN_FIELD = 'jeton-envoi';

const SUBMISSION_TTL_MINUTES = 24 * 60;
const TOKEN = /^[0-9a-f-]{16,64}$/i;

/** Le jeton reçu d'un formulaire, s'il a la forme attendue. */
export function submissionToken(value: unknown): string | null {
  return typeof value === 'string' && TOKEN.test(value) ? value : null;
}

function guardKey(owner: string, scope: string, token: string, payload: unknown): string {
  const digest = createHash('sha256').update(token).update('\0').update(JSON.stringify(payload)).digest('hex');
  return `${owner}:${scope}:${digest}`;
}

/**
 * Exécute `work` au premier envoi et rend son résultat ; aux envois suivants, rend le résultat
 * du premier sans rien refaire. Sans jeton, l'action s'exécute normalement.
 */
export async function once(
  trx: Tx,
  user: { readonly id: string | null; readonly owner?: string },
  scope: string,
  token: string | null | undefined,
  payload: unknown,
  now: Date,
  work: () => Promise<string>,
): Promise<string> {
  if (token === null || token === undefined) return work();
  const key = guardKey(user.owner ?? user.id ?? 'public', scope, token, payload);
  const expiresAt = addMinutes(now, SUBMISSION_TTL_MINUTES);
  const claimed = await trx
    .insertInto('action_guards')
    .values({ key, user_id: user.id, expires_at: expiresAt })
    .onConflict((oc) => oc.column('key').doUpdateSet({ expires_at: expiresAt, result: null }).where('action_guards.expires_at', '<=', now))
    .returning('key')
    .executeTakeFirst();
  if (claimed === undefined) {
    const first = await trx.selectFrom('action_guards').select('result').where('key', '=', key).executeTakeFirst();
    return first?.result ?? '';
  }
  const result = await work();
  await trx.updateTable('action_guards').set({ result }).where('key', '=', key).execute();
  return result;
}

/** Durée maximale d'un appel à l'IA dans une requête web : au-delà, le verrou se libère seul. */
export const ACTION_LOCK_MS = 3 * 60_000;

/** Lance `work` si aucun appel identique n'est en cours ; sinon, refuse sans rien facturer. */
export async function withActionLock<T>(db: Database, key: string, now: Date, work: () => Promise<T>): Promise<T> {
  const lockKey = `verrou:${key}`;
  const expiresAt = new Date(now.getTime() + ACTION_LOCK_MS);
  const claimed = await asSystem(db, async (trx) => {
    await trx.deleteFrom('action_guards').where('expires_at', '<', now).execute();
    return trx
      .insertInto('action_guards')
      .values({ key: lockKey, user_id: null, expires_at: expiresAt })
      .onConflict((oc) => oc.column('key').doUpdateSet({ expires_at: expiresAt }).where('action_guards.expires_at', '<=', now))
      .returning('key')
      .executeTakeFirst();
  });
  if (claimed === undefined) throw new RefusedError('ia_en_cours', 'L’IA travaille déjà sur cette demande.');
  try {
    return await work();
  } finally {
    await asSystem(db, (trx) => trx.deleteFrom('action_guards').where('key', '=', lockKey).execute());
  }
}

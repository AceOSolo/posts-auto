/**
 * Mot de passe facultatif, choisi par la personne dans Mon compte (en plus du lien, SEC-03).
 *
 * - Seule l'empreinte est stockée : scrypt, sel aléatoire propre à chaque mot de passe.
 * - Au moins 10 caractères ; rien d'autre d'imposé (pas de règle de composition).
 * - Limite de débit : 5 essais manqués par adresse et 30 par adresse IP, par quart d'heure.
 * - Même réponse que l'adresse soit connue ou non, et même temps de calcul.
 * - La connexion ouvre la même session que le lien : la double authentification s'applique.
 *
 * Ces tables sont réservées au système : tout passe par asSystem.
 */
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { addMinutes } from '@posts-auto/core';
import { type Database, asSystem } from '@posts-auto/db';
import { RefusedError } from '../errors.ts';
import { type SessionGrant, normalizeEmail, openSession } from './auth.ts';

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;
export const PASSWORD_FAILURES_PER_EMAIL = 5;
export const PASSWORD_FAILURES_PER_IP = 30;
export const PASSWORD_RATE_WINDOW_MINUTES = 15;

const SCRYPT = { N: 32_768, r: 8, p: 1, keyLength: 32 } as const;
// 128 × N × r = 32 Mo : la limite par défaut de Node (32 Mo) est juste trop basse.
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

function derive(password: string, salt: Buffer, params: { N: number; r: number; p: number; keyLength: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password.normalize('NFC'), salt, params.keyLength, { N: params.N, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM }, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

/** Empreinte au format « scrypt$N$r$p$sel$clé » (sel et clé en base64url). */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, key] = stored.split('$');
  if (scheme !== 'scrypt' || salt === undefined || key === undefined) return false;
  const expected = Buffer.from(key, 'base64url');
  const actual = await derive(password, Buffer.from(salt, 'base64url'), { N: Number(n), r: Number(r), p: Number(p), keyLength: expected.length });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Calculée une fois : une adresse inconnue coûte le même calcul qu'une adresse connue.
let decoy: Promise<string> | null = null;
const decoyHash = () => (decoy ??= hashPassword(randomBytes(16).toString('hex')));

export interface PasswordStatus {
  readonly set: boolean;
  readonly updatedAt: Date | null;
}

export async function passwordStatus(db: Database, userId: string): Promise<PasswordStatus> {
  const row = await asSystem(db, (trx) => trx.selectFrom('user_passwords').select('updated_at').where('user_id', '=', userId).executeTakeFirst());
  return { set: row !== undefined, updatedAt: row?.updated_at ?? null };
}

/** Choisit ou remplace le mot de passe. Renvoie l'adresse à prévenir. */
export async function setPassword(db: Database, userId: string, password: string, confirmation: string, now: Date): Promise<{ readonly email: string; readonly replaced: boolean }> {
  const length = [...password].length;
  if (length < PASSWORD_MIN_LENGTH) throw new RefusedError('mot_de_passe_court', `Au moins ${PASSWORD_MIN_LENGTH} caractères.`);
  if (length > PASSWORD_MAX_LENGTH) throw new RefusedError('mot_de_passe_long', `Au plus ${PASSWORD_MAX_LENGTH} caractères.`);
  if (password !== confirmation) throw new RefusedError('mot_de_passe_different', 'Les deux saisies ne correspondent pas.');
  const hash = await hashPassword(password);
  return asSystem(db, async (trx) => {
    const user = await trx.selectFrom('users').select('email').where('id', '=', userId).executeTakeFirstOrThrow();
    if (password.trim().toLowerCase() === user.email.toLowerCase()) throw new RefusedError('mot_de_passe_email', 'Le mot de passe ne peut pas être votre adresse e-mail.');
    const previous = await trx.selectFrom('user_passwords').select('user_id').where('user_id', '=', userId).executeTakeFirst();
    await trx
      .insertInto('user_passwords')
      .values({ user_id: userId, password_hash: hash, updated_at: now })
      .onConflict((oc) => oc.column('user_id').doUpdateSet({ password_hash: hash, updated_at: now }))
      .execute();
    return { email: user.email, replaced: previous !== undefined };
  });
}

/** Retire le mot de passe : la connexion repasse par le lien. Renvoie l'adresse à prévenir, ou null s'il n'y en avait pas. */
export async function removePassword(db: Database, userId: string): Promise<{ readonly email: string } | null> {
  return asSystem(db, async (trx) => {
    const removed = await trx.deleteFrom('user_passwords').where('user_id', '=', userId).returning('user_id').executeTakeFirst();
    if (removed === undefined) return null;
    return trx.selectFrom('users').select('email').where('id', '=', userId).executeTakeFirstOrThrow();
  });
}

export type PasswordLogin =
  | { readonly kind: 'ok'; readonly session: SessionGrant }
  /** Adresse inconnue, sans mot de passe, ou mot de passe faux : un seul et même message. */
  | { readonly kind: 'invalid' }
  | { readonly kind: 'rate_limited' };

export async function loginWithPassword(
  db: Database,
  rawEmail: string,
  password: string,
  now: Date,
  meta: { ip?: string; userAgent?: string } = {},
): Promise<PasswordLogin> {
  const email = normalizeEmail(rawEmail);
  if (email === null || password === '' || [...password].length > PASSWORD_MAX_LENGTH) return { kind: 'invalid' };
  const since = addMinutes(now, -PASSWORD_RATE_WINDOW_MINUTES);

  const found = await asSystem(db, async (trx) => {
    const byEmail = await trx
      .selectFrom('password_login_failures')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('email', '=', email)
      .where('created_at', '>', since)
      .executeTakeFirstOrThrow();
    if (Number(byEmail.n) >= PASSWORD_FAILURES_PER_EMAIL) return 'rate_limited' as const;
    if (meta.ip !== undefined) {
      const byIp = await trx
        .selectFrom('password_login_failures')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('ip', '=', meta.ip)
        .where('created_at', '>', since)
        .executeTakeFirstOrThrow();
      if (Number(byIp.n) >= PASSWORD_FAILURES_PER_IP) return 'rate_limited' as const;
    }
    return (
      (await trx
        .selectFrom('users')
        .innerJoin('user_passwords as p', 'p.user_id', 'users.id')
        .select(['users.id', 'p.password_hash'])
        .where('users.email', '=', email)
        .executeTakeFirst()) ?? null
    );
  });
  if (found === 'rate_limited') return { kind: 'rate_limited' };

  // Le calcul (lent, voulu) se fait hors transaction.
  const valid = await verifyPassword(password, found?.password_hash ?? (await decoyHash()));
  return asSystem(db, async (trx) => {
    if (found === null || !valid) {
      await trx.insertInto('password_login_failures').values({ email, ip: meta.ip ?? null, created_at: now }).execute();
      return { kind: 'invalid' };
    }
    // Les fautes de frappe d'avant ne comptent plus.
    await trx.deleteFrom('password_login_failures').where('email', '=', email).execute();
    return { kind: 'ok', session: await openSession(trx, found.id, now, meta) };
  });
}

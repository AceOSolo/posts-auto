import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RefusedError } from '../errors.ts';
import { resolveSession } from './auth.ts';
import { hashPassword, loginWithPassword, passwordStatus, removePassword, setPassword, verifyPassword } from './password.ts';

let db: Database;
let userId: string;
let email: string;
const NOW = new Date('2026-12-04T09:00:00Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const SECRET = 'cheval batterie agrafe';

async function emailOf(id: string): Promise<string> {
  const row = await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', id).executeTakeFirstOrThrow());
  return row.email;
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RefusedError) return error.code;
    throw error;
  }
  throw new Error('refus attendu');
}

beforeAll(async () => {
  db = await openTestDatabase();
  userId = await createUser(db, 'mdp');
  email = await emailOf(userId);
});
afterAll(() => closeTestDatabase(db));

describe('empreinte du mot de passe', () => {
  it('ne stocke jamais le mot de passe et sale chaque empreinte', async () => {
    const a = await hashPassword(SECRET);
    const b = await hashPassword(SECRET);
    expect(a).not.toContain(SECRET);
    expect(a).not.toBe(b);
    expect(await verifyPassword(SECRET, a)).toBe(true);
    expect(await verifyPassword('cheval batterie agrafes', a)).toBe(false);
  });

  it('accepte les accents saisis sous une autre forme Unicode', async () => {
    const stored = await hashPassword('café crème du matin');
    expect(await verifyPassword('café crème du matin', stored)).toBe(true);
  });

  it('refuse une empreinte illisible', async () => {
    expect(await verifyPassword(SECRET, 'n’importe quoi')).toBe(false);
  });
});

describe('choisir son mot de passe', () => {
  it('refuse un mot de passe trop court, deux saisies différentes ou son adresse e-mail', async () => {
    expect(await refusal(setPassword(db, userId, 'court', 'court', NOW))).toBe('mot_de_passe_court');
    expect(await refusal(setPassword(db, userId, SECRET, `${SECRET}!`, NOW))).toBe('mot_de_passe_different');
    expect(await refusal(setPassword(db, userId, email.toUpperCase(), email.toUpperCase(), NOW))).toBe('mot_de_passe_email');
    expect(await passwordStatus(db, userId)).toEqual({ set: false, updatedAt: null });
  });

  it('enregistre, puis remplace, en renvoyant l’adresse à prévenir', async () => {
    expect(await setPassword(db, userId, 'premier mot de passe', 'premier mot de passe', NOW)).toEqual({ email, replaced: false });
    expect(await setPassword(db, userId, SECRET, SECRET, later(1))).toEqual({ email, replaced: true });
    expect(await passwordStatus(db, userId)).toEqual({ set: true, updatedAt: later(1) });
    const stored = await asSystem(db, (trx) => trx.selectFrom('user_passwords').select('password_hash').where('user_id', '=', userId).executeTakeFirstOrThrow());
    expect(stored.password_hash).toMatch(/^scrypt\$32768\$8\$1\$/);
  });
});

describe('connexion par mot de passe', () => {
  it('ouvre une session, sans tenir compte de la casse de l’adresse', async () => {
    const outcome = await loginWithPassword(db, ` ${email.toUpperCase()} `, SECRET, later(10), { ip: '192.0.2.10', userAgent: 'Firefox' });
    if (outcome.kind !== 'ok') throw new Error(`connexion attendue, reçu ${outcome.kind}`);
    expect((await resolveSession(db, outcome.session.sessionToken, later(11)))?.userId).toBe(userId);
  });

  it('répond pareil pour un mot de passe faux, une adresse inconnue ou un compte sans mot de passe', async () => {
    const other = await createUser(db, 'sans-mdp');
    expect(await loginWithPassword(db, email, 'mauvais mot de passe', later(20))).toEqual({ kind: 'invalid' });
    expect(await loginWithPassword(db, 'inconnu@exemple.test', SECRET, later(20))).toEqual({ kind: 'invalid' });
    expect(await loginWithPassword(db, await emailOf(other), SECRET, later(20))).toEqual({ kind: 'invalid' });
    expect(await loginWithPassword(db, 'pas une adresse', SECRET, later(20))).toEqual({ kind: 'invalid' });
  });

  it('bloque l’adresse après 5 essais manqués par quart d’heure, même avec le bon mot de passe', async () => {
    const target = await createUser(db, 'limite-mdp');
    const address = await emailOf(target);
    await setPassword(db, target, SECRET, SECRET, later(100));
    for (let i = 0; i < 5; i += 1) expect(await loginWithPassword(db, address, `faux ${i} mot de passe`, later(100))).toEqual({ kind: 'invalid' });
    expect(await loginWithPassword(db, address, SECRET, later(101))).toEqual({ kind: 'rate_limited' });
    expect((await loginWithPassword(db, address, SECRET, later(116))).kind).toBe('ok'); // fenêtre passée
  });

  it('remet le compteur à zéro après une connexion réussie', async () => {
    const target = await createUser(db, 'remise-mdp');
    const address = await emailOf(target);
    await setPassword(db, target, SECRET, SECRET, later(200));
    for (let i = 0; i < 4; i += 1) await loginWithPassword(db, address, 'faute de frappe', later(200));
    expect((await loginWithPassword(db, address, SECRET, later(201))).kind).toBe('ok');
    for (let i = 0; i < 4; i += 1) await loginWithPassword(db, address, 'faute de frappe', later(202));
    expect((await loginWithPassword(db, address, SECRET, later(203))).kind).toBe('ok');
  });

  it('bloque une adresse IP qui essaie trop d’adresses', async () => {
    const ip = '198.51.100.7';
    for (let i = 0; i < 30; i += 1) await loginWithPassword(db, `essai${i}@exemple.test`, SECRET, later(300), { ip });
    expect(await loginWithPassword(db, email, SECRET, later(301), { ip })).toEqual({ kind: 'rate_limited' });
    expect((await loginWithPassword(db, email, SECRET, later(301), { ip: '198.51.100.8' })).kind).toBe('ok');
  });

  it('laisse la double authentification en attente', async () => {
    const target = await createUser(db, 'mfa-mdp');
    await setPassword(db, target, SECRET, SECRET, later(400));
    await asSystem(db, (trx) => trx.insertInto('user_totp').values({ user_id: target, secret_encrypted: Buffer.from('x'), confirmed_at: later(400) }).execute());
    const outcome = await loginWithPassword(db, await emailOf(target), SECRET, later(401));
    if (outcome.kind !== 'ok') throw new Error('connexion attendue');
    expect((await resolveSession(db, outcome.session.sessionToken, later(402)))?.mfaPending).toBe(true);
  });

  it('ne fonctionne plus une fois le mot de passe retiré', async () => {
    expect(await removePassword(db, userId)).toEqual({ email });
    expect(await removePassword(db, userId)).toBeNull();
    expect(await loginWithPassword(db, email, SECRET, later(500))).toEqual({ kind: 'invalid' });
  });
});

import { type Database, asSystem, asUser } from '@posts-auto/db';
import { closeTestDatabase, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { once, submissionToken, withActionLock } from './guards.ts';

let db: Database;
let alice: string;
let bob: string;
const NOW = new Date('2026-11-20T10:00:00Z');
const TOKEN = '11111111-1111-4111-8111-111111111111';

beforeAll(async () => {
  db = await openTestDatabase();
  alice = await createUser(db, 'alice-garde');
  bob = await createUser(db, 'bob-garde');
});
afterAll(() => closeTestDatabase(db));

describe('un envoi, un effet', () => {
  it('reconnaît un jeton valable', () => {
    expect(submissionToken(TOKEN)).toBe(TOKEN);
    expect(submissionToken('court')).toBeNull();
    expect(submissionToken(null)).toBeNull();
  });

  it('deux envois simultanés du même formulaire : un seul effet, le même résultat', async () => {
    let runs = 0;
    const send = () =>
      asUser(db, alice, (trx) =>
        once(trx, { id: alice }, 'essai', TOKEN, { texte: 'a' }, NOW, async () => {
          runs += 1;
          return 'resultat-1';
        }),
      );
    const results = await Promise.all([send(), send()]);
    expect(runs).toBe(1);
    expect(results).toEqual(['resultat-1', 'resultat-1']);
  });

  it('un contenu corrigé après un retour arrière compte comme un nouvel envoi', async () => {
    let runs = 0;
    const send = (texte: string) =>
      asUser(db, alice, (trx) =>
        once(trx, { id: alice }, 'retour', TOKEN, { texte }, NOW, async () => {
          runs += 1;
          return texte;
        }),
      );
    await send('premier');
    expect(await send('corrigé')).toBe('corrigé');
    expect(runs).toBe(2);
  });

  it('un premier envoi en échec ne bloque pas le suivant', async () => {
    const send = (fail: boolean) =>
      asUser(db, alice, (trx) =>
        once(trx, { id: alice }, 'echec', TOKEN, {}, NOW, async () => {
          if (fail) throw new Error('refus');
          return 'ok';
        }),
      );
    await expect(send(true)).rejects.toThrow('refus');
    expect(await send(false)).toBe('ok');
  });

  it('deux personnes ne partagent jamais un envoi, et chacune ne voit que les siens', async () => {
    const send = (userId: string) => asUser(db, userId, (trx) => once(trx, { id: userId }, 'partage', TOKEN, {}, NOW, async () => userId));
    expect(await send(alice)).toBe(alice);
    expect(await send(bob)).toBe(bob);
    const visible = await asUser(db, bob, (trx) => trx.selectFrom('action_guards').select('user_id').execute());
    expect(new Set(visible.map((row) => row.user_id))).toEqual(new Set([bob]));
  });
});

describe('un seul appel à l’IA à la fois', () => {
  it('un second appel pendant le premier est refusé, sans lancer le travail', async () => {
    let runs = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withActionLock(db, 'essai-ia', NOW, async () => {
      runs += 1;
      await held;
      return 'fini';
    });
    await expect.poll(() => runs).toBe(1);
    await expect(withActionLock(db, 'essai-ia', NOW, async () => (runs += 1))).rejects.toMatchObject({ code: 'ia_en_cours' });
    expect(runs).toBe(1);
    release();
    expect(await first).toBe('fini');
    expect(await withActionLock(db, 'essai-ia', NOW, async () => 'suivant')).toBe('suivant');
  });

  it('le verrou est rendu après une erreur, et expire si le serveur s’arrête', async () => {
    await expect(withActionLock(db, 'essai-erreur', NOW, async () => Promise.reject(new Error('panne')))).rejects.toThrow('panne');
    expect(await withActionLock(db, 'essai-erreur', NOW, async () => 'repris')).toBe('repris');
    await asSystem(db, (trx) => trx.insertInto('action_guards').values({ key: 'verrou:essai-abandon', user_id: null, expires_at: new Date(NOW.getTime() - 1000) }).execute());
    expect(await withActionLock(db, 'essai-abandon', NOW, async () => 'libre')).toBe('libre');
  });
});

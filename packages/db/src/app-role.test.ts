import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, inject } from 'vitest';
import { ensureApplicationRole } from './app-role.ts';
import { type Database, createDatabase } from './client.ts';
import { asSystem, asUser } from './context.ts';
import './testing/provided-context.ts';
import { type TempDatabase, cloneTempDatabase } from './testing/temp-database.ts';

const role = `rostra_test_${randomBytes(4).toString('hex')}`;
let temp: TempDatabase;
let admin: Database;

const urlFor = (password: string) => {
  const url = new URL(temp.url);
  url.username = role;
  url.password = password;
  return url.toString();
};

async function asRole<T>(password: string, work: (db: Database) => Promise<T>): Promise<T> {
  const db = createDatabase(urlFor(password), { maxConnections: 1 });
  try {
    return await work(db);
  } finally {
    await db.destroy();
  }
}

beforeAll(async () => {
  temp = await cloneTempDatabase(inject('databaseUrl'), 'posts_auto_test_role');
  admin = createDatabase(temp.url, { maxConnections: 2 });
  await ensureApplicationRole(admin, role, 'premier-secret');
});

afterAll(async () => {
  await admin?.destroy();
  await temp?.drop();
  const cleanup = createDatabase(inject('databaseUrl'), { maxConnections: 1 });
  await sql.raw(`DROP ROLE IF EXISTS "${role}"`).execute(cleanup);
  await cleanup.destroy();
});

describe('compte de connexion de production', () => {
  it('n’est ni superutilisateur ni dispensé de la RLS', async () => {
    const row = await asRole('premier-secret', async (db) => (await sql<{ rolsuper: boolean; rolbypassrls: boolean; rolinherit: boolean }>`select rolsuper, rolbypassrls, rolinherit from pg_roles where rolname = session_user`.execute(db)).rows[0]);
    expect(row).toEqual({ rolsuper: false, rolbypassrls: false, rolinherit: false });
  });

  it('une requête sans enveloppe échoue au lieu de contourner le cloisonnement', async () => {
    await asRole('premier-secret', async (db) => {
      await expect(db.selectFrom('users').select('id').execute()).rejects.toThrow(/permission denied/);
    });
  });

  it('fonctionne sous app_web (RLS) et sous app_worker', async () => {
    await asRole('premier-secret', async (db) => {
      const visible = await asUser(db, '00000000-0000-4000-8000-000000000000', (trx) => trx.selectFrom('workspaces').select('id').execute());
      expect(visible).toEqual([]);
      await expect(asSystem(db, (trx) => trx.selectFrom('workspaces').select('id').execute())).resolves.toBeInstanceOf(Array);
    });
  });

  it('relancer aligne le mot de passe sans erreur', async () => {
    await ensureApplicationRole(admin, role, "nouveau'secret");
    await expect(asRole("nouveau'secret", (db) => sql`select 1`.execute(db))).resolves.toBeDefined();
    await expect(asRole('premier-secret', (db) => sql`select 1`.execute(db))).rejects.toThrow();
    await ensureApplicationRole(admin, role, 'premier-secret');
  });

  it('refuse de toucher au compte d’administration ou un nom invalide', async () => {
    const { rows } = await sql<{ name: string }>`select session_user as name`.execute(admin);
    await expect(ensureApplicationRole(admin, rows[0]?.name as string, 'x')).rejects.toThrow();
    await expect(ensureApplicationRole(admin, 'x"; DROP ROLE app_web; --', 'x')).rejects.toThrow(/invalide/);
    await expect(ensureApplicationRole(admin, 'app_worker', 'x')).rejects.toThrow(/invalide/);
  });
});

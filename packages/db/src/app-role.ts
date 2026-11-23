/**
 * Compte de connexion de l'application en production (web et worker).
 *
 * Il ne possède aucun droit par lui-même (NOINHERIT) : il ne peut que basculer sur `app_web`
 * ou `app_worker`, ce que font `asUser` et `asSystem`. Une requête lancée sans cette enveloppe
 * échoue au lieu de contourner le cloisonnement. Les migrations et les sauvegardes gardent le
 * compte d'administration.
 */
import { type Kysely, sql } from 'kysely';

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const RESERVED = new Set(['app_web', 'app_worker', 'postgres']);
const ATTRIBUTES = 'LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS';

/** Crée le compte, ou aligne ses attributs et son mot de passe. Sans effet sur un administrateur. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function ensureApplicationRole(db: Kysely<any>, name: string, password: string): Promise<void> {
  if (!ROLE_NAME.test(name) || RESERVED.has(name)) throw new Error(`Nom de compte applicatif invalide : « ${name} »`);
  if (password === '') throw new Error('Mot de passe du compte applicatif manquant');
  await db.transaction().execute(async (trx) => {
    const { rows } = await sql<{ is_session: boolean; exists: boolean; is_super: boolean; quoted: string }>`
      select session_user = ${name} as is_session,
             exists (select 1 from pg_roles where rolname = ${name}) as exists,
             coalesce((select rolsuper from pg_roles where rolname = ${name}), false) as is_super,
             quote_literal(${password}) as quoted`.execute(trx);
    const role = rows[0];
    if (role === undefined) throw new Error('Lecture des rôles impossible');
    if (role.is_session || role.is_super) throw new Error(`Le compte applicatif « ${name} » doit être distinct du compte d’administration`);
    await sql.raw(`${role.exists ? 'ALTER' : 'CREATE'} ROLE "${name}" ${ATTRIBUTES} PASSWORD ${role.quoted}`).execute(trx);
    await sql.raw(`GRANT app_web, app_worker TO "${name}"`).execute(trx);
  });
}

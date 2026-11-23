/** Applique les migrations en attente : npm run migrate -w @posts-auto/db */
import { ensureApplicationRole } from '../app-role.ts';
import { DEFAULT_DATABASE_URL, createDatabase } from '../client.ts';
import { migrateToLatest } from '../migrator.ts';

const url = process.env['DATABASE_URL'] ?? DEFAULT_DATABASE_URL;
const db = createDatabase(url, { maxConnections: 1 });

try {
  const results = await migrateToLatest(db);
  if (results.length === 0) console.log('Base à jour, aucune migration à appliquer.');
  for (const result of results) console.log(`${result.status === 'Success' ? '✔' : '✘'} ${result.migrationName}`);
  // Production : compte de connexion du web et du worker, sans droit propre.
  const appUser = process.env['APP_DB_USER'];
  const appPassword = process.env['APP_DB_PASSWORD'];
  if (appUser && appPassword) {
    await ensureApplicationRole(db, appUser, appPassword);
    console.log(`✔ Compte de connexion de l’application : ${appUser}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await db.destroy();
}

/** Au démarrage du serveur : refuse une configuration de production dangereuse. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { assertLeastPrivilegeDatabase, assertProductionConfig, isPublicDeployment, UnsafeDatabaseRoleError } = await import('@posts-auto/services');
  try {
    assertProductionConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  if (!isPublicDeployment(process.env) || !process.env.DATABASE_URL) return;
  const { createDatabase } = await import('@posts-auto/db');
  const db = createDatabase(process.env.DATABASE_URL, { maxConnections: 1 });
  try {
    await assertLeastPrivilegeDatabase(db, process.env);
  } catch (error) {
    if (error instanceof UnsafeDatabaseRoleError) {
      console.error(error.message);
      process.exit(1);
    }
    // Base momentanément injoignable : le serveur démarre et /sante signale la panne.
    console.error(JSON.stringify({ level: 'error', event: 'demarrage.base_injoignable' }));
  } finally {
    await db.destroy();
  }
}

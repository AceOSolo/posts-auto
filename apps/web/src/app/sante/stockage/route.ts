/**
 * Second point de contrôle : 200 si la dernière sauvegarde est récente et le disque sous 80 %,
 * 503 sinon. Séparé de /sante : le service peut tourner alors que le stockage demande une action.
 */
import { storageHealth } from '@posts-auto/services';
import { database } from '../../../server/context.ts';

export const dynamic = 'force-dynamic';

export async function GET() {
  const { ok, problems } = await storageHealth(database(), new Date(), process.env);
  if (!ok) console.error(JSON.stringify({ at: new Date().toISOString(), level: 'error', event: 'sante.stockage', problemes: problems }));
  return Response.json({ ok }, { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
}

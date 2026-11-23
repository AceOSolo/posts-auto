/**
 * Point de contrôle de la supervision (NF-07) : 200 si la base répond et si les tâches de fond
 * tournent, 503 sinon. Le public ne reçoit que cet état ; le détail va au journal du serveur.
 */
import { serviceHealth } from '@posts-auto/services';
import { database } from '../../server/context.ts';

export const dynamic = 'force-dynamic';

export async function GET() {
  const { ok, problems } = await serviceHealth(database(), new Date(), process.env);
  if (!ok) console.error(JSON.stringify({ at: new Date().toISOString(), level: 'error', event: 'sante.service', problemes: problems }));
  return Response.json({ ok }, { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
}

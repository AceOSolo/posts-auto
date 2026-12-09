/**
 * Images des posts, servies seulement aux personnes qui voient le post (RLS) ;
 * jamais d'adresse publique (SEC-07 : URL privées).
 */
import { findMediaForUser } from '@posts-auto/services';
import { database, readMediaIfPresent } from '../../../server/context.ts';
import { logDeniedAccess } from '../../../server/security-log.ts';
import { currentUserId } from '../../../server/session.ts';
import { mediaResponse } from '../../../server/media-response.ts';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request, { params }: { params: Promise<{ assetId: string }> }) {
  const { assetId } = await params;
  const userId = await currentUserId();
  if (userId === null || !UUID.test(assetId)) return new Response('Introuvable', { status: 404 });
  const media = await findMediaForUser(database(), userId, assetId);
  if (media === null) {
    logDeniedAccess({ userId, resource: 'media', id: assetId });
    return new Response('Introuvable', { status: 404 });
  }
  const bytes = await readMediaIfPresent(media.storageKey);
  if (bytes === null) return new Response('Introuvable', { status: 404 });
  return mediaResponse(request, bytes, {
    'Content-Type': media.mime,
    'Cache-Control': 'private, max-age=3600',
    'Content-Security-Policy': "default-src 'none'",
  });
}

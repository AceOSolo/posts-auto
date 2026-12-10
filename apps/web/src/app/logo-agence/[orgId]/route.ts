/**
 * M12 / ROL-03 : logo d'une agence, montré à ses clients (application, page de validation ouverte
 * depuis un e-mail, sans session). Un logo de marque n'a rien de confidentiel : l'adresse est publique.
 * Elle change à chaque nouveau logo (`?v=`), d'où une longue mise en cache.
 */
import { agencyLogo } from '@posts-auto/services';
import { database } from '../../../server/context.ts';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request, { params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  if (!UUID.test(orgId)) return new Response('Introuvable', { status: 404 });
  const logo = await agencyLogo(database(), orgId);
  if (logo === null) return new Response('Introuvable', { status: 404 });
  const versioned = new URL(request.url).searchParams.get('v') === logo.version;
  return new Response(Buffer.from(logo.bytes), {
    headers: {
      'Content-Type': logo.type,
      'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
      'Content-Security-Policy': "default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

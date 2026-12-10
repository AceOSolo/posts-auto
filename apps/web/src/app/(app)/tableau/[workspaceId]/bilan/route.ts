/**
 * M7 : bilan trimestriel PDF de l'espace, à montrer à la direction (trimestre en cours, ou
 * ?trimestre=precedent), avec la valeur médiatique des pages si ?valeur=oui.
 */
import { NotFoundError, RefusedError, parisQuarter, quarterlyReportPdf } from '@posts-auto/services';
import { appUrl, database } from '../../../../../server/context.ts';
import { currentUserId } from '../../../../../server/session.ts';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request, { params }: { params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;
  const userId = await currentUserId();
  if (userId === null || !UUID.test(workspaceId)) return new Response('Introuvable', { status: 404 });
  const search = new URL(request.url).searchParams;
  const now = new Date();
  const at = search.get('trimestre') === 'precedent' ? new Date(parisQuarter(now).start.getTime() - 86_400_000) : now;
  let report;
  try {
    report = await quarterlyReportPdf(database(), userId, workspaceId, at, { mediaValue: search.get('valeur') === 'oui' }, now);
  } catch (error) {
    if (error instanceof NotFoundError) return new Response('Introuvable', { status: 404 });
    if (error instanceof RefusedError) return Response.redirect(`${appUrl()}/?client=${workspaceId}&message=${encodeURIComponent(error.code)}#statistiques`, 303);
    throw error;
  }
  return new Response(new Uint8Array(report.pdf), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${report.fileName.replace(/[^\w.-]/g, '_')}"`,
      'Cache-Control': 'no-store',
    },
  });
}

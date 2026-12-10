/**
 * M4 : demande de post avec une vidéo. Une vidéo (200 Mo au plus) dépasse la limite des actions
 * serveur : le formulaire l'envoie ici, puis suit l'adresse rendue, ou affiche la raison du refus
 * sans rien perdre de la saisie.
 */
import { ForbiddenError, MAX_VIDEO_BYTES, NotFoundError, RefusedError, createPostRequest } from '@posts-auto/services';
import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { appUrl, database, mediaStore } from '../../../../../server/context.ts';
import { messageFor } from '../../../../../server/messages.ts';
import { currentUserId } from '../../../../../server/session.ts';
import { UUID, readRequestForm } from '../../request-input.ts';

export const dynamic = 'force-dynamic';

/** Le reste du formulaire (texte, photos refusées avec une vidéo) tient largement dans cette marge. */
const FORM_MARGIN_BYTES = 2 * 1024 * 1024;

const refused = (message: string, status = 400) => Response.json({ ok: false, message }, { status });

export async function POST(request: Request, { params }: { params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;
  if (!UUID.test(workspaceId)) return refused('Espace inconnu.', 404);
  // Le cookie de session est en SameSite=Lax ; l'origine est vérifiée en plus.
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== new URL(appUrl()).origin) return refused('Envoi refusé.', 403);
  const userId = await currentUserId();
  if (userId === null) return refused('Votre session a expiré : reconnectez-vous, puis renvoyez la demande.', 401);
  if (Number(request.headers.get('content-length') ?? 0) > MAX_VIDEO_BYTES + FORM_MARGIN_BYTES) return refused(messageFor('video_too_large')?.text ?? 'Vidéo trop lourde.', 413);
  const form = await request.formData().catch(() => null);
  if (form === null) return refused('La demande n’a pas pu être lue : réessayez.');
  const now = new Date();
  try {
    await createPostRequest(database(), mediaStore(), userId, workspaceId, await readRequestForm(form, workspaceId, userId, now), now);
  } catch (error) {
    if (error instanceof NotFoundError) return refused('Espace inconnu.', 404);
    if (error instanceof ForbiddenError) return refused(messageFor('interdit')?.text ?? 'Action non autorisée.', 403);
    if (error instanceof RefusedError) return refused(messageFor(error.code)?.text ?? error.message);
    console.error('Demande de post avec vidéo non enregistrée', error);
    return refused('La demande n’a pas pu être envoyée : vérifiez-la, puis réessayez.', 500);
  }
  revalidatePath(`/demandes/${workspaceId}`);
  return Response.json({ ok: true, href: `/demandes/${workspaceId}?message=demande-envoyee&envoi=${randomUUID()}` });
}

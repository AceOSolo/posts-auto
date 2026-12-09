/**
 * M4 : envoi de la vidéo d'un post. Formulaire classique (multipart, sans JavaScript) : une vidéo
 * dépasse la limite des actions serveur, elle arrive donc par cette route, puis la page du post
 * s'affiche avec le message du résultat.
 */
import { ForbiddenError, MAX_VIDEO_BYTES, NotFoundError, RefusedError, addPostVideo } from '@posts-auto/services';
import { appUrl, database, mediaStore } from '../../../../../server/context.ts';
import { requireUserId } from '../../../../../server/session.ts';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) return new Response('Introuvable', { status: 404 });
  // Le cookie de session est en SameSite=Lax ; l'origine est vérifiée en plus.
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== new URL(appUrl()).origin) return new Response('Interdit', { status: 403 });
  const userId = await requireUserId();
  const back = (message: string) => Response.redirect(`${appUrl()}/posts/${id}?message=${encodeURIComponent(message)}#format`, 303);

  if (Number(request.headers.get('content-length') ?? 0) > MAX_VIDEO_BYTES + 1024 * 1024) return back('video_too_large');
  const form = await request.formData().catch(() => null);
  const file = form?.get('video');
  if (form === null || form === undefined || !(file instanceof File) || file.size === 0) return back('video_absente');
  const stamp = form.get('contenu');
  try {
    await addPostVideo(
      database(),
      mediaStore(),
      userId,
      id,
      { bytes: new Uint8Array(await file.arrayBuffer()), title: String(form.get('titre') ?? '') },
      new Date(),
      typeof stamp === 'string' && stamp !== '' ? { contentStamp: stamp } : {},
    );
  } catch (error) {
    if (error instanceof NotFoundError) return new Response('Introuvable', { status: 404 });
    if (error instanceof ForbiddenError) return back('interdit');
    if (error instanceof RefusedError) return back(error.code);
    throw error;
  }
  return back('video-ajoutee');
}

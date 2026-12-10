import { DEFAULT_WORKSPACE_CALENDAR, atLocal } from '@posts-auto/core';
import { asUser } from '@posts-auto/db';
import { NotFoundError, type PostRequestInput, RefusedError, SUBMIT_TOKEN_FIELD, type UploadedPhoto, submissionToken } from '@posts-auto/services';
import { database } from '../../../server/context.ts';
import type { RequestFormValues } from './request-form-state.ts';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (form: FormData, name: string) => String(form.get(name) ?? '');

/**
 * Lit le formulaire de demande (IDE-03), qu'il arrive par l'action serveur ou, avec une vidéo
 * trop lourde pour elle, par la route d'envoi (M4).
 */
export async function readRequestForm(form: FormData, workspaceId: string, userId: string, now: Date): Promise<PostRequestInput> {
  // Quand publier : au prochain créneau libre, dès que possible, ou à la date et l'heure saisies
  // (à l'heure de l'espace). Sans choix, une date saisie vaut « à une date précise ».
  let wishedAt: Date | null = null;
  const when = text(form, 'quand');
  const day = text(form, 'date');
  if (when === 'vite') {
    wishedAt = now;
  } else if (when === 'date' && day === '') {
    throw new RefusedError('date_invalide', 'Date ou heure invalide.');
  } else if (when !== 'creneau' && day !== '') {
    const timeZone = await asUser(database(), userId, async (trx) => (await trx.selectFrom('workspaces').select('timezone').where('id', '=', workspaceId).executeTakeFirst())?.timezone);
    if (timeZone === undefined) throw new NotFoundError('Espace');
    try {
      wishedAt = atLocal(day, text(form, 'heure') || '12:00', { ...DEFAULT_WORKSPACE_CALENDAR, timeZone });
    } catch {
      wishedAt = null;
    }
    if (wishedAt === null) throw new RefusedError('date_invalide', 'Date ou heure invalide.');
  }
  const photos: UploadedPhoto[] = [];
  for (const file of form.getAll('photos')) {
    if (file instanceof File && file.size > 0) photos.push({ bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type });
  }
  const videoFile = form.get('video');
  const video = videoFile instanceof File && videoFile.size > 0 ? new Uint8Array(await videoFile.arrayBuffer()) : null;
  return {
    rawText: text(form, 'demande'),
    links: text(form, 'liens'),
    wishedAt,
    accountIds: form.getAll('comptes').map(String).filter((id) => UUID.test(id)),
    photos,
    video,
    submission: submissionToken(form.get(SUBMIT_TOKEN_FIELD)),
  };
}

/** Ce qui a été saisi, rendu tel quel quand la demande n'a pas pu partir (W2-03). */
export function requestFormValues(form: FormData): RequestFormValues {
  return { demande: text(form, 'demande'), comptes: form.getAll('comptes').map(String), quand: text(form, 'quand'), date: text(form, 'date'), heure: text(form, 'heure'), liens: text(form, 'liens') };
}

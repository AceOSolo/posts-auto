'use server';

import { randomUUID } from 'node:crypto';
import { DEFAULT_WORKSPACE_CALENDAR, atLocal } from '@posts-auto/core';
import { asUser } from '@posts-auto/db';
import { ModelError } from '@posts-auto/ai';
import { ForbiddenError, NotFoundError, RefusedError, SUBMIT_TOKEN_FIELD, type UploadedPhoto, createPostRequest, interpretPostRequest, retryPostRequest, submissionToken } from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { notFound, redirect } from 'next/navigation';
import { database, mediaStore, model, usdToEur } from '../../../server/context.ts';
import { messageFor } from '../../../server/messages.ts';
import { requireUserId } from '../../../server/session.ts';
import type { RequestFormState } from './request-form-state.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (form: FormData, name: string) => String(form.get(name) ?? '');

/**
 * IDE-03 : dépôt d'une demande de post ; la tâche de fond la traite dans l'heure (IDE-06).
 * Refusée, la demande revient avec tout ce qui a été saisi et la raison (W2-03).
 */
export async function createRequestAction(workspaceId: string, _state: RequestFormState, form: FormData): Promise<RequestFormState> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  const now = new Date();
  let message: string;
  try {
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
    await createPostRequest(
      database(),
      mediaStore(),
      userId,
      workspaceId,
      {
        rawText: text(form, 'demande'),
        links: text(form, 'liens'),
        wishedAt,
        accountIds: form.getAll('comptes').map(String).filter((id) => UUID.test(id)),
        photos,
        submission: submissionToken(form.get(SUBMIT_TOKEN_FIELD)),
      },
      now,
    );
    message = 'demande-envoyee';
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else if (error instanceof RefusedError) message = error.code;
    else {
      console.error('Demande de post non enregistrée', error);
      message = 'demande-non-envoyee';
    }
  }
  if (message !== 'demande-envoyee') {
    return {
      message: messageFor(message)?.text ?? 'La demande n’a pas pu être envoyée : vérifiez-la, puis réessayez.',
      values: { demande: text(form, 'demande'), comptes: form.getAll('comptes').map(String), quand: text(form, 'quand'), date: text(form, 'date'), heure: text(form, 'heure'), liens: text(form, 'liens') },
    };
  }
  revalidatePath(`/demandes/${workspaceId}`);
  // « envoi » : un formulaire vierge après chaque demande partie.
  redirect(`/demandes/${workspaceId}?message=${message}&envoi=${randomUUID()}`);
}

/** « Réessayer » sur une demande qui n'a pas abouti, sans rien ressaisir. */
export async function retryRequestAction(workspaceId: string, requestId: string): Promise<void> {
  if (!UUID.test(workspaceId) || !UUID.test(requestId)) notFound();
  const userId = await requireUserId();
  let message = 'demande-relancee';
  try {
    await retryPostRequest(database(), userId, workspaceId, requestId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else if (error instanceof RefusedError) message = error.code;
    else throw error;
  }
  revalidatePath(`/demandes/${workspaceId}`);
  redirect(`/demandes/${workspaceId}?message=${encodeURIComponent(message)}`);
}

export type PrefillResult =
  | {
      readonly ok: true;
      readonly accountIds: readonly string[];
      readonly wishedDate: string | null;
      readonly wishedTime: string | null;
      readonly links: readonly string[];
      readonly title: string;
      readonly toSpecify: readonly string[];
      readonly suspicious: boolean;
    }
  | { readonly ok: false; readonly message: string };

/** IDE-04 : pré-remplissage du formulaire par l'IA (avec JavaScript ; le formulaire marche sans). */
export async function interpretRequestAction(workspaceId: string, rawText: string): Promise<PrefillResult> {
  if (!UUID.test(workspaceId)) return { ok: false, message: 'Espace inconnu.' };
  const userId = await requireUserId();
  try {
    const result = await interpretPostRequest(database(), model(), userId, workspaceId, String(rawText ?? ''), new Date(), usdToEur());
    return {
      ok: true,
      accountIds: result.accountIds,
      wishedDate: result.wishedDate,
      wishedTime: result.wishedTime,
      links: result.links,
      title: result.title,
      toSpecify: result.toSpecify,
      suspicious: result.suspiciousInstructions.length > 0,
    };
  } catch (error) {
    if (error instanceof RefusedError) return { ok: false, message: error.message };
    if (error instanceof ForbiddenError || error instanceof NotFoundError) return { ok: false, message: 'Vous ne pouvez pas faire de demande dans cet espace.' };
    if (error instanceof ModelError) return { ok: false, message: 'L’IA n’a pas pu lire la demande. Remplissez les champs à la main.' };
    throw error;
  }
}

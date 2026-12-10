'use server';

import { randomUUID } from 'node:crypto';
import { ModelError } from '@posts-auto/ai';
import { ForbiddenError, NotFoundError, RefusedError, createPostRequest, interpretPostRequest, retryPostRequest } from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { notFound, redirect } from 'next/navigation';
import { database, mediaStore, model, usdToEur } from '../../../server/context.ts';
import { messageFor } from '../../../server/messages.ts';
import { requireUserId } from '../../../server/session.ts';
import type { RequestFormState } from './request-form-state.ts';
import { readRequestForm, requestFormValues } from './request-input.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    await createPostRequest(database(), mediaStore(), userId, workspaceId, await readRequestForm(form, workspaceId, userId, now), now);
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
      values: requestFormValues(form),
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

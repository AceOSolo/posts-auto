'use server';

import { ForbiddenError, NotFoundError, RefusedError, forgetVoice, importLinkedInArchive, saveVoiceFingerprint, setAccountLanguage } from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { notFound, redirect } from 'next/navigation';
import { database, model, usdToEur } from '../../../server/context.ts';
import { requireUserId } from '../../../server/session.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** M1 : actions de la page « Voix » d'un compte ; le message revient par l'adresse. */
async function run(workspaceId: string, accountId: string, action: (userId: string, now: Date) => Promise<string>): Promise<never> {
  if (!UUID.test(workspaceId) || !UUID.test(accountId)) notFound();
  const userId = await requireUserId();
  let message: string;
  try {
    message = await action(userId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else if (error instanceof RefusedError) message = error.code;
    else throw error;
  }
  const path = `/comptes/${workspaceId}/fiche/${accountId}/voix`;
  revalidatePath(path);
  redirect(`${path}?message=${encodeURIComponent(message)}`);
}

export async function importArchiveAction(workspaceId: string, accountId: string, form: FormData): Promise<void> {
  await run(workspaceId, accountId, async (userId, now) => {
    const file = form.get('archive');
    if (!(file instanceof File) || file.size === 0) return 'archive_absente';
    await importLinkedInArchive(database(), model(), userId, accountId, { bytes: new Uint8Array(await file.arrayBuffer()) }, now, { usdToEur: usdToEur() });
    return 'voix_importee';
  });
}

export async function saveFingerprintAction(workspaceId: string, accountId: string, form: FormData): Promise<void> {
  await run(workspaceId, accountId, async (userId, now) => {
    await saveVoiceFingerprint(database(), userId, accountId, String(form.get('empreinte') ?? ''), now);
    return 'voix_modifiee';
  });
}

/** M18 : langue des posts du compte. */
export async function setLanguageAction(workspaceId: string, accountId: string, form: FormData): Promise<void> {
  await run(workspaceId, accountId, async (userId, now) => {
    await setAccountLanguage(database(), userId, accountId, String(form.get('langue') ?? ''), now);
    return 'langue_enregistree';
  });
}

export async function forgetVoiceAction(workspaceId: string, accountId: string): Promise<void> {
  await run(workspaceId, accountId, async (userId, now) => {
    await forgetVoice(database(), userId, accountId, now);
    return 'voix_oubliee';
  });
}

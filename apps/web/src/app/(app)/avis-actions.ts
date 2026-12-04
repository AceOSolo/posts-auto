'use server';

import { RefusedError, recordNps } from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { database } from '../../server/context.ts';
import { requireUserId } from '../../server/session.ts';

/** M8 : avis du client à 30 jours, ou « Plus tard ». */
export async function npsAction(form: FormData): Promise<void> {
  const userId = await requireUserId();
  const later = form.get('choix') === 'plus-tard';
  const raw = String(form.get('note') ?? '');
  let message = later ? 'avis-plus-tard' : 'avis-merci';
  try {
    await recordNps(database(), userId, later ? null : raw === '' ? Number.NaN : Number(raw), String(form.get('commentaire') ?? ''), new Date());
  } catch (error) {
    if (error instanceof RefusedError) message = error.code;
    else throw error;
  }
  revalidatePath('/');
  redirect(`/?avis=${message}#avis`);
}

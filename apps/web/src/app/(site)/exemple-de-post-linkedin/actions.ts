'use server';

import { RefusedError, writeExpressSample } from '@posts-auto/services';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { database, model } from '../../../server/context.ts';

/** M16, outil 3 : post d'exemple à partir du site d'une entreprise, sans compte. */
export async function expressSampleAction(form: FormData): Promise<void> {
  const forwarded = (await headers()).get('x-forwarded-for')?.split(',')[0]?.trim();
  const ip = forwarded && /^[\d.:a-f]+$/i.test(forwarded) ? forwarded : 'inconnue';
  const cap = Number.parseInt(process.env['PUBLIC_TOOL_DAILY_CAP'] ?? '', 10);
  let target: string;
  try {
    const id = await writeExpressSample(database(), model(), { website: String(form.get('site') ?? ''), company: String(form.get('entreprise') ?? ''), ip }, new Date(), Number.isFinite(cap) && cap > 0 ? { dailyCap: cap } : {});
    target = `/exemple-de-post-linkedin?r=${id}#resultat`;
  } catch (error) {
    if (!(error instanceof RefusedError)) throw error;
    target = `/exemple-de-post-linkedin?erreur=${encodeURIComponent(error.code)}#outil`;
  }
  redirect(target);
}

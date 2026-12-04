'use server';

import { NotFoundError, setLeaderboardOptIn } from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { notFound, redirect } from 'next/navigation';
import { database } from '../../../server/context.ts';
import { requireUserId } from '../../../server/session.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** M11 : chacun choisit pour lui-même d'apparaître dans le classement de l'équipe. */
export async function leaderboardOptInAction(workspaceId: string, form: FormData): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  try {
    await setLeaderboardOptIn(database(), userId, workspaceId, form.get('classement') === 'oui');
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  revalidatePath(`/espace/${workspaceId}`);
  redirect(`/espace/${workspaceId}#equipe`);
}

'use server';

import { ForbiddenError, NotFoundError, RefusedError, setLeaderboardOptIn, setTeamGoal } from '@posts-auto/services';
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

/** M11 : défi du mois, fixé ou retiré par le propriétaire ou un administrateur. */
export async function teamGoalAction(workspaceId: string, form: FormData): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  const remove = form.get('retirer') === '1';
  const raw = String(form.get('objectif') ?? '').trim();
  let code: string;
  try {
    await setTeamGoal(database(), userId, workspaceId, remove ? null : /^\d{1,4}$/.test(raw) ? Number(raw) : Number.NaN);
    code = remove ? 'defi-retire' : 'defi-fixe';
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof ForbiddenError) notFound();
    if (!(error instanceof RefusedError)) throw error;
    code = error.code;
  }
  revalidatePath(`/espace/${workspaceId}`);
  redirect(`/espace/${workspaceId}?message=${code}#defi`);
}

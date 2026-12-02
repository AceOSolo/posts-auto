import { NotFoundError, listMembers } from '@posts-auto/services';
import { notFound } from 'next/navigation';
import { database } from './context.ts';

/** Membres d'un espace ; un espace invisible pour cette personne donne une page 404. */
export async function membersOrNotFound(userId: string, workspaceId: string): ReturnType<typeof listMembers> {
  try {
    return await listMembers(database(), userId, workspaceId);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
}

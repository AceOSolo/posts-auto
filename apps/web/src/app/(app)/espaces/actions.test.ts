import { beforeEach, describe, expect, it, vi } from 'vitest';

/** W1-04 : avec une double authentification en retard, un client peut toujours partir. */
const session = vi.hoisted(() => ({ requirePersonalSession: vi.fn(async () => 'personne'), requireUserId: vi.fn(async () => 'personne') }));

vi.mock('../../../server/session.ts', () => session);
vi.mock('../../../server/context.ts', () => ({ billing: () => null, database: () => ({}) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('404');
  },
  redirect: (target: string) => {
    throw new Error(`redirection:${target}`);
  },
}));
vi.mock('@posts-auto/services', () => {
  class Refused extends Error {
    code = 'refus';
  }
  return {
    ForbiddenError: class extends Error {},
    NotFoundError: class extends Error {},
    RefusedError: Refused,
    cancelOrgClosure: vi.fn(),
    cancelWorkspaceDeletion: vi.fn(),
    createWorkspace: vi.fn(),
    requestOrgClosure: vi.fn(),
    requestWorkspaceDeletion: vi.fn(),
    syncBillingEmails: vi.fn(),
    transferOwnership: vi.fn(),
  };
});

const { requestOrgClosureAction, requestWorkspaceDeletionAction, transferOwnershipAction } = await import('./actions.ts');

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const NEW_OWNER = '22222222-2222-4222-8222-222222222222';
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
};

describe('partir du service avec une double authentification en retard', () => {
  beforeEach(() => session.requirePersonalSession.mockClear());

  it('fermer l’organisation reste ouvert', async () => {
    await expect(requestOrgClosureAction(WORKSPACE, form({ confirmation: 'Org' }))).rejects.toThrow(/fermeture-programmee/);
    expect(session.requirePersonalSession).toHaveBeenCalledWith(`/espaces/${WORKSPACE}`, { mfaOverdueAllowed: true });
  });

  it('transmettre la propriété reste ouvert', async () => {
    await expect(transferOwnershipAction(WORKSPACE, form({ proprietaire: NEW_OWNER }))).rejects.toThrow(/propriete-transmise/);
    expect(session.requirePersonalSession).toHaveBeenCalledWith(`/espaces/${WORKSPACE}`, { mfaOverdueAllowed: true });
  });

  it('l’obligation ne change pas pour le reste : supprimer un espace la demande toujours', async () => {
    await expect(requestWorkspaceDeletionAction(WORKSPACE, form({ confirmation: 'Espace' }))).rejects.toThrow(/espace-suppression-programmee/);
    expect(session.requirePersonalSession).toHaveBeenCalledWith(`/espaces/${WORKSPACE}`, {});
  });
});

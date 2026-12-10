'use server';

import {
  ForbiddenError,
  NotFoundError,
  RefusedError,
  cancelOrgClosure,
  cancelWorkspaceDeletion,
  createWorkspace,
  requestOrgClosure,
  requestWorkspaceDeletion,
  BRAND_LOGO_MAX_BYTES,
  setWhiteLabelBrand,
  setWhiteLabelName,
  syncBillingEmails,
  transferOwnership,
} from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { notFound, redirect } from 'next/navigation';
import { billing, database } from '../../../server/context.ts';
import { requirePersonalSession, requireUserId } from '../../../server/session.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Nouvel espace (un client de l'agence) ; on poursuit par son assistant de démarrage. */
export async function createWorkspaceAction(workspaceId: string, form: FormData): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  let target: string;
  try {
    const created = await createWorkspace(database(), userId, workspaceId, String(form.get('nom') ?? ''), new Date());
    target = `/demarrage/${created}?message=espace-cree`;
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) target = `/espaces/${workspaceId}?message=interdit`;
    else if (error instanceof RefusedError) target = `/espaces/${workspaceId}?message=${encodeURIComponent(error.code)}`;
    else throw error;
  }
  revalidatePath('/', 'layout');
  redirect(target);
}

/**
 * Partir reste possible avec une double authentification en retard (W1-04) : fermer
 * l'organisation et en transmettre la propriété ne demandent pas d'installer une application.
 * L'obligation elle-même ne change pas pour le reste de l'application.
 */
const LEAVING_STAYS_OPEN = { mfaOverdueAllowed: true } as const;

/** Actions du propriétaire sur l'organisation : le résultat s'affiche sur la page des espaces. */
async function run(workspaceId: string, action: (userId: string, now: Date) => Promise<string>, options: { readonly mfaOverdueAllowed?: boolean } = {}): Promise<never> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requirePersonalSession(`/espaces/${workspaceId}`, options);
  let message: string;
  try {
    message = await action(userId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else if (error instanceof RefusedError) message = error.code;
    else throw error;
  }
  revalidatePath('/', 'layout');
  redirect(`/espaces/${workspaceId}?message=${encodeURIComponent(message)}`);
}

/** M12 : nom affiché aux clients de l'agence dans les e-mails (marque blanche). */
export async function whiteLabelAction(workspaceId: string, form: FormData): Promise<void> {
  await run(workspaceId, async (userId) => {
    await setWhiteLabelName(database(), userId, workspaceId, String(form.get('marque') ?? ''));
    return 'marque-blanche-enregistree';
  });
}

/** M12 / ROL-03 : couleur et logo vus par les clients de l'agence. */
export async function whiteLabelBrandAction(workspaceId: string, form: FormData): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    const file = form.get('logo');
    let logo: Uint8Array | null = null;
    if (file instanceof File && file.size > 0) {
      // Un fichier trop lourd est refusé sans être lu en entier.
      if (file.size > BRAND_LOGO_MAX_BYTES) return 'logo_marque_trop_lourd';
      logo = new Uint8Array(await file.arrayBuffer());
    }
    const color = form.get('sans-couleur') === 'oui' ? '' : String(form.get('couleur') ?? '');
    await setWhiteLabelBrand(database(), userId, workspaceId, { color, logo, removeLogo: form.get('retirer-logo') === 'oui' }, now);
    return 'marque-agence-enregistree';
  });
}

export async function requestWorkspaceDeletionAction(workspaceId: string, form: FormData): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    await requestWorkspaceDeletion(database(), userId, workspaceId, String(form.get('confirmation') ?? ''), now);
    return 'espace-suppression-programmee';
  });
}

export async function cancelWorkspaceDeletionAction(workspaceId: string): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    await cancelWorkspaceDeletion(database(), userId, workspaceId, now);
    return 'espace-suppression-annulee';
  }, { mfaOverdueAllowed: true });
}

export async function requestOrgClosureAction(workspaceId: string, form: FormData): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    await requestOrgClosure(database(), userId, workspaceId, String(form.get('confirmation') ?? ''), now);
    return 'fermeture-programmee';
  }, LEAVING_STAYS_OPEN);
}

export async function cancelOrgClosureAction(workspaceId: string): Promise<void> {
  await run(workspaceId, async (userId, now) => {
    await cancelOrgClosure(database(), userId, workspaceId, now);
    return 'fermeture-annulee';
  }, { mfaOverdueAllowed: true });
}

export async function transferOwnershipAction(workspaceId: string, form: FormData): Promise<void> {
  const newOwner = String(form.get('proprietaire') ?? '');
  await run(workspaceId, async (userId, now) => {
    if (!UUID.test(newOwner)) throw new RefusedError('proprietaire_invalide', 'Choisissez une personne.');
    await transferOwnership(database(), userId, workspaceId, newOwner, now);
    // L'adresse reste notée en cas d'échec : la tâche de facturation la renverra à Stripe.
    const provider = billing();
    if (provider !== null) await syncBillingEmails(database(), provider).catch(() => undefined);
    return 'propriete-transmise';
  }, LEAVING_STAYS_OPEN);
}

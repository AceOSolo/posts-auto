'use server';

import { ModelError } from '@posts-auto/ai';
import {
  DRAFT_FIELDS,
  type DraftField,
  type EditorialAnswers,
  ForbiddenError,
  NotFoundError,
  ONBOARDING_STEP_KEYS,
  type OnboardingStepKey,
  RefusedError,
  SUBMIT_TOKEN_FIELD,
  applySuggestedSlots,
  assignValidator,
  cleanAnswers,
  discardEditorialDraft,
  launchFirstGeneration,
  inviteValidator,
  prepareEditorialDraft,
  saveCompanyInfo,
  setOnboardingClosed,
  startEmptyDraft,
  submissionToken,
  updateDraftField,
  validateAccountsMyself,
  validateEditorialDraft,
  writeSamplePostFor,
} from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { database, model, usdToEur } from '../../../server/context.ts';
import { sendInvitation } from '../../../server/invitations.ts';
import { requireUserId } from '../../../server/session.ts';
import { STEP_COOKIE, STEP_COOKIE_MAX_AGE, encodeStepCookie, parseStepCookie } from './step-cookie.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function run(workspaceId: string, back: string, action: (userId: string, now: Date) => Promise<string | null>): Promise<never> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  let message: string | null;
  try {
    message = await action(userId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else if (error instanceof RefusedError) message = error.code;
    else throw error;
  }
  revalidatePath(`/demarrage/${workspaceId}`);
  if (message === null) redirect(back);
  redirect(`${back}${back.includes('?') ? '&' : '?'}message=${encodeURIComponent(message)}`);
}

async function rememberStep(workspaceId: string, step: OnboardingStepKey): Promise<void> {
  (await cookies()).set(STEP_COOKIE, encodeStepCookie(workspaceId, step), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: STEP_COOKIE_MAX_AGE,
  });
}

/** X2-07 : la personne est revenue aux étapes, ce détour-là est clos. Un nouveau départ n'est pas touché. */
export async function forgetStepAction(mark: string): Promise<void> {
  const jar = await cookies();
  const current = parseStepCookie(jar.get(STEP_COOKIE)?.value);
  if (current !== null && `${current.workspaceId}.${current.step}.${current.mark}` === mark) jar.delete(STEP_COOKIE);
}

/** Pages où une étape se poursuit ; la cible vient d'une liste fermée, jamais d'une adresse reçue. */
function stepTarget(workspaceId: string, target: string): string | null {
  const fixed: Record<string, string> = {
    profil: `/comptes/${workspaceId}/connecter`,
    comptes: `/comptes/${workspaceId}`,
    ligne: `/ligne/${workspaceId}?proposer=1#proposer`,
    charte: `/visuels/${workspaceId}#proposer-charte`,
    import: `/planning/${workspaceId}/import?depuis=demarrage`,
    redaction: `/planning/${workspaceId}/redactions`,
  };
  if (target in fixed) return fixed[target] ?? null;
  const account = /^fiche:(.+)$/.exec(target)?.[1];
  return account !== undefined && UUID.test(account) ? `/comptes/${workspaceId}/fiche/${account}` : null;
}

/** Part faire une étape sur sa page, en gardant le fil du démarrage. */
export async function openStepAction(workspaceId: string, step: string, target: string): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  await requireUserId();
  const key = ONBOARDING_STEP_KEYS.find((candidate) => candidate === step);
  const destination = stepTarget(workspaceId, target);
  if (key === undefined || destination === null) notFound();
  await rememberStep(workspaceId, key);
  redirect(destination);
}

/** Étape 1 : l'entreprise ; on passe ensuite à l'étape suivante. */
export async function saveCompanyAction(workspaceId: string, form: FormData): Promise<void> {
  const text = (name: string) => String(form.get(name) ?? '');
  await run(workspaceId, `/demarrage/${workspaceId}`, async (userId, now) => {
    await saveCompanyInfo(database(), userId, workspaceId, { name: text('nom'), website: text('site'), sector: text('secteur'), size: text('taille') }, now);
    return 'entreprise-enregistree';
  });
}

/** Prépare la ligne à relire, puis ouvre sa relecture ; une relecture commencée est reprise telle quelle. */
async function prepareLine(workspaceId: string, answers: EditorialAnswers | null, failure: string): Promise<never> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  let destination = `/demarrage/${workspaceId}/ligne`;
  try {
    await prepareEditorialDraft(database(), model(), userId, workspaceId, answers === null ? {} : { answers }, new Date(), { usdToEur: usdToEur() });
    await rememberStep(workspaceId, 'ligne');
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    const code = error instanceof ForbiddenError ? 'interdit' : error instanceof RefusedError ? error.code : error instanceof ModelError ? 'ia-indisponible' : null;
    if (code === null) throw error;
    destination = `${failure}&message=${encodeURIComponent(code)}`;
  }
  revalidatePath(`/demarrage/${workspaceId}`);
  redirect(destination);
}

/** Étape 3 : l'IA propose la ligne éditoriale à partir du site ; elle reste à relire et à valider (ONB-04). */
export async function prepareLineAction(workspaceId: string): Promise<void> {
  await prepareLine(workspaceId, null, `/demarrage/${workspaceId}?etape=ligne`);
}

/** Étape 3, sans site ni posts : trois réponses simples suffisent à l'IA. */
export async function prepareLineFromAnswersAction(workspaceId: string, form: FormData): Promise<void> {
  const answers = cleanAnswers({ offer: String(form.get('vend') ?? ''), audience: String(form.get('cible') ?? ''), tone: String(form.get('ton') ?? '') });
  const failure = `/demarrage/${workspaceId}?etape=ligne&sans-site=1`;
  if (answers === null) redirect(`${failure}&message=reponses_incompletes`);
  await prepareLine(workspaceId, answers, failure);
}

/** Étape 3 : écrire sa ligne soi-même, dans le même écran de relecture. */
export async function writeLineMyselfAction(workspaceId: string): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  let destination = `/demarrage/${workspaceId}/ligne`;
  try {
    await startEmptyDraft(database(), userId, workspaceId);
    await rememberStep(workspaceId, 'ligne');
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (!(error instanceof ForbiddenError)) throw error;
    destination = `/demarrage/${workspaceId}?etape=ligne&message=interdit`;
  }
  revalidatePath(`/demarrage/${workspaceId}`);
  redirect(destination);
}

/** Abandonne la ligne en relecture pour repartir de zéro. */
export async function restartLineAction(workspaceId: string): Promise<void> {
  await run(workspaceId, `/demarrage/${workspaceId}?etape=ligne`, async (userId) => {
    await discardEditorialDraft(database(), userId, workspaceId);
    return null;
  });
}

/** Enregistre la correction d'un champ dès sa saisie : rien n'est perdu en cas de départ. */
export async function saveDraftFieldAction(workspaceId: string, field: string, value: string): Promise<{ readonly ok: boolean }> {
  if (!UUID.test(workspaceId)) return { ok: false };
  const key = DRAFT_FIELDS.find((candidate): candidate is DraftField => candidate === field);
  if (key === undefined) return { ok: false };
  const userId = await requireUserId();
  try {
    await updateDraftField(database(), userId, workspaceId, key, String(value ?? '').slice(0, 8000));
    return { ok: true };
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof ForbiddenError || error instanceof RefusedError) return { ok: false };
    throw error;
  }
}

/** Valide la ligne relue : elle sert dès la première rédaction. */
export async function validateLineAction(workspaceId: string): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  let destination = `/demarrage/${workspaceId}?message=ligne-enregistree`;
  try {
    await validateEditorialDraft(database(), userId, workspaceId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    const code = error instanceof ForbiddenError ? 'interdit' : error instanceof RefusedError ? error.code : null;
    if (code === null) throw error;
    destination = code === 'ligne_sans_brouillon' ? `/demarrage/${workspaceId}?etape=ligne&message=${code}` : `/demarrage/${workspaceId}/ligne?message=${encodeURIComponent(code)}`;
  }
  revalidatePath(`/demarrage/${workspaceId}`);
  revalidatePath(`/ligne/${workspaceId}`);
  redirect(destination);
}

/** Étape 4 : créneaux conseillés pour les comptes qui n'en ont pas. */
export async function applySlotsAction(workspaceId: string): Promise<void> {
  await run(workspaceId, `/demarrage/${workspaceId}`, async (userId, now) => {
    await applySuggestedSlots(database(), userId, workspaceId, now);
    return null;
  });
}

/** Étape 4 : la personne valide elle-même les comptes qui n'ont encore personne (page d'entreprise). */
export async function validateMyselfAction(workspaceId: string): Promise<void> {
  await run(workspaceId, `/demarrage/${workspaceId}`, async (userId, now) => {
    await validateAccountsMyself(database(), userId, workspaceId, now);
    return 'validateur-designe';
  });
}

/** X2-04, étape 4 : un membre de l'espace valide les comptes qui n'ont personne. */
export async function assignValidatorAction(workspaceId: string, form: FormData): Promise<void> {
  await run(workspaceId, `/demarrage/${workspaceId}`, async (userId, now) => {
    const memberId = String(form.get('membre') ?? '');
    if (!UUID.test(memberId)) throw new RefusedError('delegue_hors_espace', 'Choisissez une personne de l’espace.');
    await assignValidator(database(), userId, workspaceId, memberId, now);
    return 'validateur-choisi';
  });
}

/** X2-04, étape 4 : invite la personne qui décide et la nomme validatrice, en une action. */
export async function inviteValidatorAction(workspaceId: string, form: FormData): Promise<void> {
  await run(workspaceId, `/demarrage/${workspaceId}`, async (userId, now) => {
    const invited = await inviteValidator(database(), userId, workspaceId, { email: String(form.get('email') ?? ''), fullName: String(form.get('nom') ?? ''), submission: submissionToken(form.get(SUBMIT_TOKEN_FIELD)) }, now);
    if (!invited.repeated) await sendInvitation(userId, workspaceId, invited.email, 'contributor', now, 'valider');
    return 'validateur-invite';
  });
}

/** Étape 5 : première rédaction, puis celle de chaque semaine pour un nouvel espace. */
export async function launchFirstRunAction(workspaceId: string): Promise<void> {
  await run(workspaceId, `/demarrage/${workspaceId}`, async (userId, now) => {
    await launchFirstGeneration(database(), userId, workspaceId, now);
    // L'écran affiche l'état réel : un message dans l'adresse y resterait après la fin.
    return null;
  });
}

/** Termine ou ferme l'assistant ; il reste accessible à son adresse. */
export async function closeOnboardingAction(workspaceId: string, closed: boolean): Promise<void> {
  if (closed) (await cookies()).delete(STEP_COOKIE);
  await run(workspaceId, closed ? '/' : `/demarrage/${workspaceId}`, async (userId, now) => {
    await setOnboardingClosed(database(), userId, workspaceId, closed, now);
    return closed ? 'demarrage-ferme' : 'demarrage-rouvert';
  });
}

/** Post d'exemple rédigé par l'IA à partir du site de l'entreprise (jamais publié). */
export async function samplePostAction(workspaceId: string): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  let message = 'exemple-redige';
  try {
    await writeSamplePostFor(database(), model(), userId, workspaceId, new Date(), { usdToEur: usdToEur() });
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    const code = error instanceof ForbiddenError ? 'interdit' : error instanceof RefusedError ? error.code : error instanceof ModelError ? 'ia-indisponible' : null;
    if (code === null) throw error;
    message = code;
  }
  revalidatePath(`/demarrage/${workspaceId}`);
  redirect(`/demarrage/${workspaceId}?message=${encodeURIComponent(message)}#exemple`);
}

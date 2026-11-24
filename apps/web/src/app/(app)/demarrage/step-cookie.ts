import { ONBOARDING_STEP_KEYS, type OnboardingStepKey } from '@posts-auto/services';

/**
 * Étape du démarrage en cours quand la personne part la faire sur une autre page (comptes,
 * ligne éditoriale…) : la barre de retour la ramène ensuite à la suite du parcours.
 */
export const STEP_COOKIE = 'rostra_demarrage';
export const STEP_COOKIE_MAX_AGE = 24 * 60 * 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** La marque distingue deux départs vers la même étape : la barre réapparaît pour le second. */
export function encodeStepCookie(workspaceId: string, step: OnboardingStepKey, mark: string = Date.now().toString(36)): string {
  return `${workspaceId}.${step}.${mark}`;
}

export function parseStepCookie(value: string | undefined): { workspaceId: string; step: OnboardingStepKey; mark: string } | null {
  if (value === undefined) return null;
  const [workspaceId, step, mark = '', ...rest] = value.split('.');
  if (rest.length > 0 || workspaceId === undefined || !UUID.test(workspaceId) || !/^[0-9a-z]{0,16}$/.test(mark)) return null;
  const key = ONBOARDING_STEP_KEYS.find((candidate) => candidate === step);
  return key === undefined ? null : { workspaceId, step: key, mark };
}

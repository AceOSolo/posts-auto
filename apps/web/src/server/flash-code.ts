import { hidesAgencyBilling } from '@posts-auto/services';
import { headers } from 'next/headers';
import { database } from './context.ts';
import { agencyContactCode, isBillingCode } from './messages.ts';
import { REQUEST_PATH_HEADER, currentUserId } from './session.ts';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * X1-02 : un code de message vient de l'adresse et peut donc être ancien ou saisi à la main.
 * Celui qui parle de l'offre n'est montré tel quel qu'à la personne qu'elle concerne.
 */
export async function visibleFlashCode(code: string | string[] | undefined): Promise<string | string[] | undefined> {
  if (typeof code !== 'string' || !isBillingCode(code)) return code;
  const userId = await currentUserId();
  if (userId === null) return code;
  const path = (await headers()).get(REQUEST_PATH_HEADER)?.split('?')[0] ?? '';
  const reference = UUID.exec(path)?.[0] ?? null;
  if (!(await hidesAgencyBilling(database(), userId, reference))) return code;
  return agencyContactCode(code) ?? undefined;
}

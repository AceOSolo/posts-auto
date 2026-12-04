'use server';

import { RefusedError, removePushSubscription, savePushSubscription } from '@posts-auto/services';
import { headers } from 'next/headers';
import { database } from '../../../server/context.ts';
import { requireUserId } from '../../../server/session.ts';

export interface PushActionResult {
  readonly ok: boolean;
  readonly message: string;
}

/** Nom lisible de l'appareil, tiré du navigateur (pour s'y retrouver s'il y en a plusieurs). */
function deviceLabel(userAgent: string): string {
  const system = /iPhone|iPad/.test(userAgent) ? 'iPhone ou iPad' : /Android/.test(userAgent) ? 'Android' : /Mac OS X/.test(userAgent) ? 'Mac' : /Windows/.test(userAgent) ? 'Windows' : 'Appareil';
  const browser = /Edg\//.test(userAgent) ? 'Edge' : /Firefox\//.test(userAgent) ? 'Firefox' : /Chrome\//.test(userAgent) ? 'Chrome' : /Safari\//.test(userAgent) ? 'Safari' : 'navigateur';
  return `${system}, ${browser}`;
}

/** M6 : l'appareil accepte les notifications ; le navigateur envoie son abonnement Web Push. */
export async function subscribePushAction(subscriptionJson: string): Promise<PushActionResult> {
  const userId = await requireUserId();
  let subscription: unknown;
  try {
    subscription = JSON.parse(subscriptionJson);
  } catch {
    return { ok: false, message: 'Abonnement aux notifications illisible.' };
  }
  try {
    const label = deviceLabel((await headers()).get('user-agent') ?? '');
    await savePushSubscription(database(), userId, subscription as Parameters<typeof savePushSubscription>[2], label, new Date());
    return { ok: true, message: 'Notifications activées sur cet appareil.' };
  } catch (error) {
    if (error instanceof RefusedError) return { ok: false, message: error.message };
    throw error;
  }
}

export async function unsubscribePushAction(endpoint: string): Promise<PushActionResult> {
  const userId = await requireUserId();
  await removePushSubscription(database(), userId, String(endpoint).slice(0, 2000));
  return { ok: true, message: 'Notifications coupées sur cet appareil.' };
}

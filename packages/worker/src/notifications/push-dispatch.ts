/**
 * Envoi des notifications sur le téléphone (chantier M6, NOT-02), chaque minute.
 *
 * Chaque notification de l'application d'un type choisi (services/notifications/push.ts) part
 * une fois vers les appareils de la personne, avec son titre et son lien. Un appareil disparu
 * (désinstallé, permission retirée : 404 ou 410) est retiré aussitôt ; un appareil qui échoue
 * plusieurs fois d'affilée aussi. Sans clés VAPID configurées, rien ne part.
 */
import { type Database, asSystem } from '@posts-auto/db';
import { PUSH_MAX_FAILURES, describeNotification, pendingPushes } from '@posts-auto/services';
import webpush from 'web-push';

export interface PushMessage {
  readonly title: string;
  readonly body: string;
  /** Adresse dans l'application, ouverte au toucher de la notification. */
  readonly url: string;
  /** Une même étiquette remplace la notification précédente au lieu de s'empiler. */
  readonly tag: string;
}

export type PushOutcome = { readonly ok: true } | { readonly ok: false; readonly gone: boolean; readonly error: string };

export interface PushSender {
  send(device: { readonly endpoint: string; readonly p256dh: string; readonly auth: string }, message: PushMessage): Promise<PushOutcome>;
}

export interface VapidConfig {
  readonly publicKey: string;
  readonly privateKey: string;
  /** Contact de l'éditeur exigé par les services de notification (mailto: ou https:). */
  readonly subject: string;
}

export function vapidFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): VapidConfig | null {
  const publicKey = env['VAPID_PUBLIC_KEY']?.trim();
  const privateKey = env['VAPID_PRIVATE_KEY']?.trim();
  const subject = env['VAPID_SUBJECT']?.trim();
  return publicKey && privateKey && subject ? { publicKey, privateKey, subject } : null;
}

/** Envoi réel par Web Push (chiffrement et signature VAPID par la bibliothèque web-push). */
export function webPushSender(vapid: VapidConfig): PushSender {
  return {
    async send(device, message) {
      try {
        await webpush.sendNotification({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } }, JSON.stringify(message), {
          vapidDetails: vapid,
          TTL: 3600,
          urgency: 'normal',
          timeout: 10_000,
        });
        return { ok: true };
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        return { ok: false, gone: status === 404 || status === 410, error: status === undefined ? String((error as Error).message ?? error).slice(0, 200) : `HTTP ${status}` };
      }
    },
  };
}

export interface PushDispatchReport {
  readonly notifications: number;
  readonly sent: number;
  readonly removedDevices: number;
}

export async function runPushDispatch(deps: { readonly db: Database; readonly sender: PushSender | null; readonly clock?: () => Date }): Promise<PushDispatchReport> {
  if (deps.sender === null) return { notifications: 0, sent: 0, removedDevices: 0 };
  const now = (deps.clock ?? (() => new Date()))();
  const pending = await asSystem(deps.db, (trx) => pendingPushes(trx, now));
  let sent = 0;
  let removed = 0;
  for (const item of pending) {
    const { title, href } = describeNotification(item.kind, item.payload);
    const message: PushMessage = { title, body: 'Rostra', url: href ?? '/notifications', tag: `${item.kind}:${String(item.payload['postId'] ?? item.notificationId)}` };
    for (const device of item.devices) {
      const outcome = await deps.sender.send(device, message);
      await asSystem(deps.db, async (trx) => {
        if (outcome.ok) {
          sent += 1;
          await trx.updateTable('push_subscriptions').set({ last_success_at: now, failures: 0 }).where('id', '=', device.id).execute();
        } else if (outcome.gone) {
          removed += 1;
          await trx.deleteFrom('push_subscriptions').where('id', '=', device.id).execute();
        } else {
          const row = await trx.updateTable('push_subscriptions').set((eb) => ({ failures: eb('failures', '+', 1) })).where('id', '=', device.id).returning('failures').executeTakeFirst();
          if (row !== undefined && row.failures >= PUSH_MAX_FAILURES) {
            removed += 1;
            await trx.deleteFrom('push_subscriptions').where('id', '=', device.id).execute();
          }
        }
      });
    }
    // Une seule tentative par notification : elle reste lisible dans l'application.
    await asSystem(deps.db, (trx) => trx.updateTable('notifications').set({ pushed_at: now }).where('id', '=', item.notificationId).execute());
  }
  return { notifications: pending.length, sent, removedDevices: removed };
}

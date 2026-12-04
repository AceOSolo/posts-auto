/**
 * Notifications sur le téléphone (chantier M6, NOT-02 ; docs/cadrage/02-ce-qui-manque.md).
 *
 * Rostra s'installe comme une application (écran d'accueil). Chaque appareil qui accepte les
 * notifications enregistre son point d'envoi Web Push ; les notifications de l'application
 * qui demandent un geste (post à valider, rappel, erreur…) y sont poussées par le worker.
 *
 * Sécurité : le serveur envoie des requêtes à l'adresse fournie par le navigateur. Seules les
 * adresses HTTPS des services de notification connus sont acceptées (pas d'accès au réseau
 * interne par ce biais).
 */
import { type Database, type Tx, asSystem } from '@posts-auto/db';
import { RefusedError } from '../errors.ts';

/** Types poussés sur le téléphone : ceux qui demandent un geste rapide, ou une bonne nouvelle attendue. */
export const PUSH_KINDS = ['posts_prets', 'rappel_validation', 'nouvelle_version', 'post_a_revalider', 'publication_erreur', 'connexion_expiree', 'demande_traitee', 'post_publie'] as const;

/** Services Web Push des navigateurs (Chrome et Android, Firefox, Safari et iOS, Edge). */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/, /^([a-z0-9-]+\.)*notify\.windows\.com$/];
/** Au-delà, une notification n'est plus poussée : elle serait périmée en arrivant. */
export const PUSH_MAX_AGE_MINUTES = 60;
/** Après tant d'échecs d'affilée (autres que « abonnement disparu »), l'appareil est retiré. */
export const PUSH_MAX_FAILURES = 5;
const MAX_DEVICES_PER_USER = 10;

export interface PushSubscriptionInput {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

export function isAllowedPushEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && url.port === '' && endpoint.length <= 2000 && PUSH_HOSTS.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}

const KEY = /^[A-Za-z0-9_-]+=*$/;

/** Enregistre (ou rattache à la personne) l'appareil ; renvoie le nombre d'appareils de la personne. */
export async function savePushSubscription(db: Database, userId: string, input: PushSubscriptionInput, deviceLabel: string | null, now: Date): Promise<number> {
  const endpoint = String(input?.endpoint ?? '');
  const p256dh = String(input?.keys?.p256dh ?? '');
  const auth = String(input?.keys?.auth ?? '');
  if (!isAllowedPushEndpoint(endpoint)) throw new RefusedError('push_adresse', 'Ce navigateur ne propose pas de notifications compatibles.');
  if (!KEY.test(p256dh) || p256dh.length > 200 || !KEY.test(auth) || auth.length > 100) throw new RefusedError('push_cles', 'Abonnement aux notifications invalide.');
  const label = (deviceLabel ?? '').slice(0, 200) || null;
  return asSystem(db, async (trx) => {
    await trx
      .insertInto('push_subscriptions')
      .values({ user_id: userId, endpoint, p256dh, auth, device_label: label, created_at: now })
      .onConflict((oc) => oc.column('endpoint').doUpdateSet({ user_id: userId, p256dh, auth, device_label: label, failures: 0 }))
      .execute();
    // Un appareil de trop : le plus ancien laisse sa place.
    const devices = await trx.selectFrom('push_subscriptions').select('id').where('user_id', '=', userId).orderBy('created_at', 'desc').execute();
    const extra = devices.slice(MAX_DEVICES_PER_USER).map((d) => d.id);
    if (extra.length > 0) await trx.deleteFrom('push_subscriptions').where('id', 'in', extra).execute();
    return Math.min(devices.length, MAX_DEVICES_PER_USER);
  });
}

export async function removePushSubscription(db: Database, userId: string, endpoint: string): Promise<void> {
  await asSystem(db, (trx) => trx.deleteFrom('push_subscriptions').where('user_id', '=', userId).where('endpoint', '=', endpoint).execute());
}

export async function countPushDevices(db: Database, userId: string): Promise<number> {
  const row = await asSystem(db, (trx) => trx.selectFrom('push_subscriptions').select((eb) => eb.fn.countAll<string>().as('n')).where('user_id', '=', userId).executeTakeFirstOrThrow());
  return Number(row.n);
}

export interface PendingPush {
  readonly notificationId: string;
  readonly userId: string;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly devices: readonly { readonly id: string; readonly endpoint: string; readonly p256dh: string; readonly auth: string }[];
}

/**
 * Notifications de l'application à pousser : types choisis, récentes, pour une personne qui a
 * au moins un appareil abonné avant la notification. Code système (worker).
 */
export async function pendingPushes(trx: Tx, now: Date, limit = 200): Promise<PendingPush[]> {
  const since = new Date(now.getTime() - PUSH_MAX_AGE_MINUTES * 60_000);
  const rows = await trx
    .selectFrom('notifications as n')
    .select(['n.id', 'n.user_id', 'n.kind', 'n.payload', 'n.created_at'])
    .where('n.channel', '=', 'in_app')
    .where('n.pushed_at', 'is', null)
    .where('n.read_at', 'is', null)
    .where('n.created_at', '>=', since)
    .where('n.kind', 'in', [...PUSH_KINDS])
    .where((eb) => eb.exists(eb.selectFrom('push_subscriptions as s').select('s.id').whereRef('s.user_id', '=', 'n.user_id')))
    .orderBy('n.created_at')
    .limit(limit)
    .execute();
  const pending: PendingPush[] = [];
  for (const row of rows) {
    const devices = await trx
      .selectFrom('push_subscriptions')
      .select(['id', 'endpoint', 'p256dh', 'auth'])
      .where('user_id', '=', row.user_id)
      .where('created_at', '<=', row.created_at)
      .execute();
    pending.push({ notificationId: String(row.id), userId: row.user_id, kind: row.kind, payload: (row.payload ?? {}) as Record<string, unknown>, devices });
  }
  return pending;
}

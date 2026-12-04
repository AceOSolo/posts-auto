import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countPushDevices, isAllowedPushEndpoint, pendingPushes, removePushSubscription, savePushSubscription } from './push.ts';

let db: Database;
let user: string;
let workspaceId: string;
const NOW = new Date('2026-12-04T09:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const KEYS = { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' };
const endpoint = (n: number) => `https://fcm.googleapis.com/fcm/send/appareil-${n}`;

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  workspaceId = org.workspaceIds[0] as string;
  user = org.ownerId;
});
afterAll(() => closeTestDatabase(db));

describe('adresses des services de notification (M6)', () => {
  it('accepte Google, Mozilla, Apple et Microsoft en HTTPS, refuse le reste', () => {
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
    expect(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc')).toBe(true);
    expect(isAllowedPushEndpoint('https://web.push.apple.com/QGuQ')).toBe(true);
    expect(isAllowedPushEndpoint('https://wns2-par02p.notify.windows.com/w/?token=abc')).toBe(true);
    expect(isAllowedPushEndpoint('http://fcm.googleapis.com/fcm/send/abc')).toBe(false);
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com:8443/x')).toBe(false);
    expect(isAllowedPushEndpoint('https://push.apple.com.attaquant.example/x')).toBe(false);
    expect(isAllowedPushEndpoint('https://127.0.0.1/x')).toBe(false);
    expect(isAllowedPushEndpoint('pas une adresse')).toBe(false);
  });
});

describe('appareils et notifications à pousser (M6)', () => {
  it('enregistre un appareil, le rattache à la dernière personne, refuse des clés invalides', async () => {
    expect(await savePushSubscription(db, user, { endpoint: endpoint(1), keys: KEYS }, 'Android, Chrome', minutes(-10))).toBe(1);
    await expect(savePushSubscription(db, user, { endpoint: 'https://evil.example/x', keys: KEYS }, null, NOW)).rejects.toMatchObject({ code: 'push_adresse' });
    await expect(savePushSubscription(db, user, { endpoint: endpoint(2), keys: { p256dh: 'a b', auth: 'x' } }, null, NOW)).rejects.toMatchObject({ code: 'push_cles' });
    const other = await createUser(db, 'autre');
    await savePushSubscription(db, other, { endpoint: endpoint(3), keys: KEYS }, null, minutes(-10));
    await savePushSubscription(db, user, { endpoint: endpoint(3), keys: KEYS }, null, minutes(-10));
    expect(await countPushDevices(db, user)).toBe(2);
    expect(await countPushDevices(db, other)).toBe(0);
  });

  it('seules les notifications récentes, d’un type choisi et non lues sont à pousser', async () => {
    const add = (kind: string, at: Date, read = false) =>
      asSystem(db, (trx) => trx.insertInto('notifications').values({ user_id: user, workspace_id: workspaceId, kind, channel: 'in_app', payload: JSON.stringify({ postId: 'p1' }), created_at: at, read_at: read ? at : null }).execute());
    await add('posts_prets', minutes(-1));
    await add('fin_essai', minutes(-1));
    await add('rappel_validation', minutes(-90));
    await add('publication_erreur', minutes(-2), true);
    const pending = await asSystem(db, (trx) => pendingPushes(trx, NOW));
    expect(pending.map((p) => p.kind)).toEqual(['posts_prets']);
    expect(pending[0]?.devices.map((d) => d.endpoint).sort()).toEqual([endpoint(1), endpoint(3)]);
  });

  it('un appareil retiré ne reçoit plus rien', async () => {
    await removePushSubscription(db, user, endpoint(1));
    await removePushSubscription(db, user, endpoint(3));
    expect(await countPushDevices(db, user)).toBe(0);
    expect(await asSystem(db, (trx) => pendingPushes(trx, NOW))).toEqual([]);
  });
});

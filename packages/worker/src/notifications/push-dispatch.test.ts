import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createOrganization, openTestDatabase } from '@posts-auto/db/testing';
import { savePushSubscription } from '@posts-auto/services';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type PushMessage, type PushOutcome, type PushSender, runPushDispatch, vapidFromEnv } from './push-dispatch.ts';

let db: Database;
let user: string;
let workspaceId: string;
const NOW = new Date('2026-12-04T09:00:00Z');
const KEYS = { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' };

/** Expéditeur simulé : la réponse dépend de l'appareil. */
function sender(outcomes: Record<string, PushOutcome>): PushSender & { sent: { endpoint: string; message: PushMessage }[] } {
  const sent: { endpoint: string; message: PushMessage }[] = [];
  return {
    sent,
    async send(device, message) {
      sent.push({ endpoint: device.endpoint, message });
      return outcomes[device.endpoint] ?? { ok: true };
    },
  };
}

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  workspaceId = org.workspaceIds[0] as string;
  user = org.ownerId;
  for (const n of [1, 2, 3]) await savePushSubscription(db, user, { endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: KEYS }, null, new Date(NOW.getTime() - 3_600_000));
  await asSystem(db, (trx) =>
    trx
      .insertInto('notifications')
      .values({ user_id: user, workspace_id: workspaceId, kind: 'posts_prets', channel: 'in_app', payload: JSON.stringify({ count: 3, workspaceId }), created_at: new Date(NOW.getTime() - 60_000) })
      .execute(),
  );
});
afterAll(() => closeTestDatabase(db));

describe('envoi des notifications sur le téléphone (M6)', () => {
  it('sans clés VAPID, rien ne part', async () => {
    expect(vapidFromEnv({})).toBeNull();
    expect(vapidFromEnv({ VAPID_PUBLIC_KEY: 'a', VAPID_PRIVATE_KEY: 'b', VAPID_SUBJECT: 'mailto:x@exemple.fr' })).toEqual({ publicKey: 'a', privateKey: 'b', subject: 'mailto:x@exemple.fr' });
    expect(await runPushDispatch({ db, sender: null, clock: () => NOW })).toEqual({ notifications: 0, sent: 0, removedDevices: 0 });
  });

  it('pousse le titre et le lien de la notification ; retire l’appareil disparu ; une seule tentative', async () => {
    const fake = sender({ 'https://fcm.googleapis.com/fcm/send/2': { ok: false, gone: true, error: 'HTTP 410' }, 'https://fcm.googleapis.com/fcm/send/3': { ok: false, gone: false, error: 'HTTP 500' } });
    expect(await runPushDispatch({ db, sender: fake, clock: () => NOW })).toEqual({ notifications: 1, sent: 1, removedDevices: 1 });
    expect(fake.sent[0]?.message).toMatchObject({ body: 'Rostra', url: expect.stringContaining('/'), tag: expect.stringMatching(/^posts_prets:/) });
    expect(fake.sent[0]?.message.title).toMatch(/valider/);
    const devices = await asSystem(db, (trx) => trx.selectFrom('push_subscriptions').select(['endpoint', 'failures']).orderBy('endpoint').execute());
    expect(devices).toEqual([
      { endpoint: 'https://fcm.googleapis.com/fcm/send/1', failures: 0 },
      { endpoint: 'https://fcm.googleapis.com/fcm/send/3', failures: 1 },
    ]);
    expect(await runPushDispatch({ db, sender: fake, clock: () => NOW })).toEqual({ notifications: 0, sent: 0, removedDevices: 0 });
  });
});

/** Fournisseur d'images mis de côté : l'éditeur est prévenu, au plus une fois par jour et par fournisseur. */
import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { describeNotification, notificationMail } from '@posts-auto/services';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alertImageIncident } from './image-incidents.ts';

let db: Database;
let admin: string;
const NOW = new Date('2026-12-04T10:00:00Z');
const incident = { provider: 'higgsfield', reason: 'balance' as const, message: 'solde Higgsfield insuffisant (HTTP 403)', pausedUntil: new Date('2026-12-04T10:30:00Z') };

beforeAll(async () => {
  db = await openTestDatabase();
  admin = await createUser(db, 'editeur-images');
  await asSystem(db, (trx) => trx.insertInto('platform_admins').values({ user_id: admin }).execute());
});
afterAll(() => closeTestDatabase(db));

const alertsFor = (provider: string) =>
  asSystem(db, (trx) =>
    trx
      .selectFrom('notifications')
      .select(['channel', 'payload'])
      .where('user_id', '=', admin)
      .where('kind', '=', 'images_fournisseur')
      .execute()
      .then((rows) => rows.filter((r) => (r.payload as { provider?: string }).provider === provider)),
  );

describe('alerte fournisseur d’images', () => {
  it('prévient par e-mail et dans l’application, une fois par jour et par fournisseur', async () => {
    expect(await alertImageIncident(db, incident, NOW)).toBe(true);
    expect(await alertImageIncident(db, incident, new Date(NOW.getTime() + 3_600_000))).toBe(false);
    expect(await alertImageIncident(db, { ...incident, provider: 'openai', reason: 'auth' }, NOW)).toBe(true);
    expect((await alertsFor('higgsfield')).map((r) => r.channel).sort()).toEqual(['email', 'in_app']);
    expect(await alertImageIncident(db, incident, new Date(NOW.getTime() + 25 * 3_600_000))).toBe(true);
    expect(await alertsFor('higgsfield')).toHaveLength(4);
  });

  it('textes : ce qu’il faut faire, et ce que voient les clients', async () => {
    const [row] = await alertsFor('openai');
    const payload = row?.payload as Record<string, unknown>;
    expect(describeNotification('images_fournisseur', payload)).toEqual({ title: 'Images : clé OpenAI refusée', href: '/admin/supervision' });
    expect(describeNotification('images_fournisseur', { provider: 'bfl', reason: 'balance' }).title).toBe('Images : solde Black Forest Labs épuisé, rechargez-le');
    const mail = notificationMail('images_fournisseur', payload, { appUrl: 'https://rostra.example', recipientName: 'Alexis', timeZone: 'Europe/Paris', now: NOW });
    expect(mail?.subject).toBe('Rostra : Images : clé OpenAI refusée');
    expect(mail?.text).toContain('fournisseur suivant de la chaîne');
  });
});

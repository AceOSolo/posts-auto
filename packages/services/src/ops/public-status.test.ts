import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { publicStatus, recordHeartbeat } from './health.ts';

const NOW = new Date('2026-12-04T09:00:00Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const PUBLIC_ENV = { NODE_ENV: 'production', APP_URL: 'https://app.exemple.fr' };
let db: Database;

beforeAll(async () => {
  db = await openTestDatabase();
});
afterAll(() => closeTestDatabase(db));

const states = async (env: Record<string, string>) => (await publicStatus(db, NOW, env)).map((c) => `${c.key}:${c.state}`);

describe('page de statut (M14)', () => {
  it('en déploiement public : chaque fonction suit son signe de vie', async () => {
    await recordHeartbeat(db, 'worker', ago(1));
    await recordHeartbeat(db, 'publication', ago(30));
    expect(await states(PUBLIC_ENV)).toEqual(['application:operationnel', 'publication:perturbe', 'redaction:operationnel']);
    await recordHeartbeat(db, 'publication', ago(1));
    expect(await states(PUBLIC_ENV)).toEqual(['application:operationnel', 'publication:operationnel', 'redaction:operationnel']);
  });

  it('une pause de l’IA perturbe la seule rédaction, avec une explication pour le client', async () => {
    await asSystem(db, (trx) => trx.insertInto('ai_service_hold').values({ reason: 'quota', detail: 'plafond', since: ago(10), until: ago(-50) }).execute());
    const status = await publicStatus(db, NOW, PUBLIC_ENV);
    expect(status.map((c) => c.state)).toEqual(['operationnel', 'operationnel', 'perturbe']);
    expect(status[2]?.detail).toMatch(/reprendra seule/);
    expect(status[0]?.detail).toBeNull();
  });
});

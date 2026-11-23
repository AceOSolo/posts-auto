import { type Database, createDatabase } from '@posts-auto/db';
import { closeTestDatabase, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertLeastPrivilegeDatabase, UnsafeDatabaseRoleError } from '../config/production.ts';
import { type HeartbeatName, type Heartbeats, evaluateService, evaluateStorage, recordHeartbeat, serviceHealth, storageHealth } from './health.ts';

const NOW = new Date('2026-11-23T12:00:00Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const beats = (entries: Partial<Record<HeartbeatName, { minutes: number; value?: number }>>): Heartbeats =>
  new Map(Object.entries(entries).map(([name, e]) => [name as HeartbeatName, { beatAt: ago(e.minutes), value: e.value ?? null }]));
const PUBLIC_ENV = { NODE_ENV: 'production', APP_URL: 'https://app.exemple.fr' };
const LOCAL_ENV = { NODE_ENV: 'production', APP_URL: 'http://localhost:3000' };

describe('état du service', () => {
  it('worker et publication récents : tout va bien', () => {
    expect(evaluateService(beats({ worker: { minutes: 1 }, publication: { minutes: 2 } }), NOW)).toEqual({ ok: true, problems: [] });
  });

  it('un worker arrêté se voit après 5 minutes', () => {
    expect(evaluateService(beats({ worker: { minutes: 6 }, publication: { minutes: 6 } }), NOW).problems).toEqual(['worker_arrete']);
  });

  it('un worker qui n’a jamais démarré se voit', () => {
    expect(evaluateService(new Map(), NOW).problems).toEqual(['worker_arrete', 'publication_arretee']);
  });

  it('une publication qui échoue en boucle se voit, même si le worker tourne', () => {
    expect(evaluateService(beats({ worker: { minutes: 1 }, publication: { minutes: 16 } }), NOW).problems).toEqual(['publication_arretee']);
  });
});

describe('état du stockage', () => {
  it('sauvegarde de la nuit et disque à 60 % : tout va bien', () => {
    expect(evaluateStorage(beats({ sauvegarde: { minutes: 600 }, disque: { minutes: 3, value: 60 } }), NOW).ok).toBe(true);
  });

  it('disque à 80 % : alerte', () => {
    expect(evaluateStorage(beats({ sauvegarde: { minutes: 60 }, disque: { minutes: 3, value: 80 } }), NOW).problems).toEqual(['disque_presque_plein']);
  });

  it('sauvegarde de plus de 26 heures : alerte', () => {
    expect(evaluateStorage(beats({ sauvegarde: { minutes: 27 * 60 }, disque: { minutes: 3, value: 10 } }), NOW).problems).toEqual(['sauvegarde_ancienne']);
  });

  it('conteneur de sauvegarde arrêté : le disque n’est plus mesuré, alerte', () => {
    expect(evaluateStorage(beats({ sauvegarde: { minutes: 60 }, disque: { minutes: 30, value: 10 } }), NOW).problems).toEqual(['disque_inconnu']);
  });
});

describe('contrôles sur la base', () => {
  let db: Database;
  beforeAll(async () => {
    db = await openTestDatabase();
  });
  afterAll(() => closeTestDatabase(db));
  // Compte d'administration de la base de test : le rôle système n'a pas le droit de supprimer.
  beforeEach(() => db.deleteFrom('system_heartbeats').execute());

  it('déploiement public sans battement : le service est signalé en panne', async () => {
    expect(await serviceHealth(db, NOW, PUBLIC_ENV)).toEqual({ ok: false, problems: ['worker_arrete', 'publication_arretee'] });
  });

  it('les battements enregistrés rétablissent l’état, et le dernier remplace le précédent', async () => {
    await recordHeartbeat(db, 'worker', ago(30));
    await recordHeartbeat(db, 'worker', ago(1));
    await recordHeartbeat(db, 'publication', ago(1));
    expect(await serviceHealth(db, NOW, PUBLIC_ENV)).toEqual({ ok: true, problems: [] });
  });

  it('le taux du disque est conservé', async () => {
    await recordHeartbeat(db, 'sauvegarde', ago(60));
    await recordHeartbeat(db, 'disque', ago(1), 91);
    expect((await storageHealth(db, NOW, PUBLIC_ENV)).problems).toEqual(['disque_presque_plein']);
  });

  it('poste local ou intégration continue : aucun worker attendu', async () => {
    expect(await serviceHealth(db, NOW, LOCAL_ENV)).toEqual({ ok: true, problems: [] });
    expect(await storageHealth(db, NOW, LOCAL_ENV)).toEqual({ ok: true, problems: [] });
  });

  it('base injoignable : signalée, sans exception', async () => {
    const down = createDatabase('postgres://x:y@127.0.0.1:1/absente', { maxConnections: 1 });
    try {
      expect(await serviceHealth(down, NOW, PUBLIC_ENV)).toEqual({ ok: false, problems: ['base_injoignable'] });
      expect(await serviceHealth(down, NOW, LOCAL_ENV)).toEqual({ ok: false, problems: ['base_injoignable'] });
    } finally {
      await down.destroy();
    }
  });

  it('refuse un compte superutilisateur sur un déploiement public seulement', async () => {
    await expect(assertLeastPrivilegeDatabase(db, PUBLIC_ENV)).rejects.toBeInstanceOf(UnsafeDatabaseRoleError);
    await expect(assertLeastPrivilegeDatabase(db, LOCAL_ENV)).resolves.toBeUndefined();
  });
});

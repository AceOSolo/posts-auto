import { FakeModel } from '@posts-auto/ai';
import type { Database } from '@posts-auto/db';
import { closeTestDatabase, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SafeFetchError } from '../net/safe-fetch.ts';
import { companyFromWebsite, expressSample, ipKey, writeExpressSample } from './express-sample.ts';

const NOW = new Date('2026-12-09T09:00:00Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const SITE = '<html><head><title>Secutop · formations sécurité</title></head><body><p>Secutop forme les équipes du BTP au travail en hauteur, au SST et à la prévention des risques depuis 2005.</p></body></html>';
const fetcher = async (url: string) => ({ url, text: SITE });
let db: Database;

beforeAll(async () => {
  db = await openTestDatabase();
});
afterAll(() => closeTestDatabase(db));

describe('outil « post d’exemple » du site (M16, outil 3)', () => {
  it('tire un nom lisible de l’adresse', () => {
    expect(companyFromWebsite('https://www.secutop.fr/accueil')).toBe('Secutop');
    expect(companyFromWebsite('exemple.com')).toBe('Exemple');
  });

  it('rédige un post à partir du site, consultable par son lien pendant 7 jours', async () => {
    const model = new FakeModel();
    const id = await writeExpressSample(db, model, { website: 'secutop.fr', ip: '203.0.113.5' }, NOW, { fetcher });
    expect(model.calls[0]?.task).toContain('Secutop forme les équipes du BTP');
    const sample = await expressSample(db, id, later(60));
    expect(sample).toMatchObject({ website: 'https://secutop.fr', company: null });
    expect(sample?.body.length).toBeGreaterThan(100);
    expect(await expressSample(db, id, later(8 * 24 * 60))).toBeNull();
    expect(await expressSample(db, 'pas-un-identifiant', NOW)).toBeNull();
  });

  it('refuse une adresse vide ou fantaisiste, et un site illisible', async () => {
    await expect(writeExpressSample(db, new FakeModel(), { website: '', ip: '203.0.113.6' }, NOW, { fetcher })).rejects.toMatchObject({ code: 'site_requis' });
    await expect(writeExpressSample(db, new FakeModel(), { website: 'pas une adresse', ip: '203.0.113.6' }, NOW, { fetcher })).rejects.toMatchObject({ code: 'site_requis' });
    const failing = async () => {
      throw new SafeFetchError('interdite', 'adresse interne refusée');
    };
    await expect(writeExpressSample(db, new FakeModel(), { website: 'intranet.local.fr', ip: '203.0.113.6' }, NOW, { fetcher: failing })).rejects.toMatchObject({ code: 'site_illisible' });
  });

  it('3 essais par heure et par adresse IP ; un plafond pour tout le site', async () => {
    for (let i = 0; i < 3; i += 1) await writeExpressSample(db, new FakeModel(), { website: 'secutop.fr', ip: '198.51.100.7' }, later(i), { fetcher });
    await expect(writeExpressSample(db, new FakeModel(), { website: 'secutop.fr', ip: '198.51.100.7' }, later(5), { fetcher })).rejects.toMatchObject({ code: 'trop_d_essais' });
    await writeExpressSample(db, new FakeModel(), { website: 'secutop.fr', ip: '198.51.100.7' }, later(70), { fetcher });
    await expect(writeExpressSample(db, new FakeModel(), { website: 'secutop.fr', ip: '198.51.100.8' }, later(71), { fetcher, dailyCap: 5 })).rejects.toMatchObject({ code: 'outil_sature' });
  });

  it('envois en parallèle : la limite tient ; un essai qui échoue compte ; IPv6 compté par réseau /64', async () => {
    const ip = '2001:db8:aa:1::1';
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => writeExpressSample(db, new FakeModel(), { website: 'secutop.fr', ip: `2001:db8:aa:1::${i + 1}` }, later(200), { fetcher })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(['trop_d_essais', 'trop_d_essais', 'trop_d_essais']);
    expect(ipKey(ip)).toBe('2001:db8:aa:1::/64');
    expect(ipKey('2001:0db8:00aa:0001:ffff:1:2:3')).toBe('2001:db8:aa:1::/64');
    expect(ipKey('::ffff:203.0.113.9')).toBe('203.0.113.9');

    // L'IA échoue : l'essai compte quand même, et rien n'est consultable.
    const broken = new FakeModel();
    broken.call = async () => {
      throw new Error('panne');
    };
    for (let i = 0; i < 3; i += 1) await expect(writeExpressSample(db, broken, { website: 'secutop.fr', ip: '192.0.2.44' }, later(300 + i), { fetcher })).rejects.toThrow('panne');
    await expect(writeExpressSample(db, new FakeModel(), { website: 'secutop.fr', ip: '192.0.2.44' }, later(305), { fetcher })).rejects.toMatchObject({ code: 'trop_d_essais' });
  });
});

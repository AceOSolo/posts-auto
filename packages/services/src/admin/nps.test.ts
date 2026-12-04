import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { npsDue, npsScore, npsSummary, recordNps } from './nps.ts';

const NOW = new Date('2026-12-04T09:00:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
let db: Database;
let owner: string;
let admin: string;

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  owner = org.ownerId;
  await asSystem(db, (trx) => trx.updateTable('organizations').set({ created_at: days(-40) }).where('id', '=', org.orgId).execute());
  admin = await createUser(db, 'admin');
  await asSystem(db, async (trx) => {
    await trx.insertInto('platform_admins').values({ user_id: admin }).execute();
    await trx.insertInto('user_totp').values({ user_id: admin, secret_encrypted: Buffer.from('x'), confirmed_at: NOW }).execute();
  });
});
afterAll(() => closeTestDatabase(db));

describe('avis à 30 jours (M8)', () => {
  it('score NPS : promoteurs moins détracteurs', () => {
    expect(npsScore([])).toBeNull();
    expect(npsScore([10, 9, 8, 6])).toBe(25);
    expect(npsScore([0, 3])).toBe(-100);
  });

  it('demandé au propriétaire après 30 jours, puis pas avant 90 jours, « Plus tard » compris', async () => {
    expect(await npsDue(db, owner, days(-15))).toBe(false);
    expect(await npsDue(db, owner, NOW)).toBe(true);
    expect(await npsDue(db, await createUser(db, 'autre'), NOW)).toBe(false);
    await recordNps(db, owner, null, null, NOW);
    expect(await npsDue(db, owner, days(30))).toBe(false);
    expect(await npsDue(db, owner, days(91))).toBe(true);
    await expect(recordNps(db, owner, 11, null, days(91))).rejects.toMatchObject({ code: 'note_invalide' });
    await recordNps(db, owner, 9, '  Le gain de temps  ', days(91));
    expect(await npsDue(db, owner, days(92))).toBe(false);
  });

  it('le back-office voit le score et les commentaires, sans les « Plus tard »', async () => {
    expect(await npsSummary(db, admin, days(92))).toEqual({ responses: 1, score: 100, comments: [{ score: 9, comment: 'Le gain de temps', at: days(91) }] });
  });
});

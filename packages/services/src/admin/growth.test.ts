import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError } from '../errors.ts';
import { type OrgMilestones, growthReport, healthOf, median, summarizeGrowth } from './growth.ts';

const NOW = new Date('2026-12-04T09:00:00Z');
const days = (n: number, from = NOW) => new Date(from.getTime() + n * 86_400_000);

const base = (over: Partial<OrgMilestones> = {}): OrgMilestones => ({
  orgId: 'o',
  name: 'Org',
  signedUpAt: days(-20),
  trialEndsAt: days(-6),
  lineAt: null,
  connectedAt: null,
  validatedAt: null,
  publishedAt: null,
  publishedInWindow: 0,
  members: 1,
  subscribed: false,
  publishedLast14Days: 0,
  overdueToValidate: 0,
  expiredAccounts: 0,
  pastDue: false,
  lastActivityAt: days(-1),
  ...over,
});

describe('entonnoir et santé, sans base (M8)', () => {
  it('médiane', () => {
    expect(median([])).toBeNull();
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  it('cohortes par semaine d’inscription, conversion des seuls essais terminés', () => {
    const active = base({ orgId: 'a', name: 'Active', lineAt: days(-20), connectedAt: days(-19), validatedAt: days(-19), publishedAt: days(-18), publishedInWindow: 3, members: 2, subscribed: true, publishedLast14Days: 4 });
    const stalled = base({ orgId: 'b', name: 'Bloquée', lineAt: days(-20) });
    const fresh = base({ orgId: 'c', name: 'Récente', signedUpAt: days(-2), trialEndsAt: days(12), connectedAt: days(-2), publishedAt: days(-1), publishedInWindow: 1, publishedLast14Days: 1 });
    const report = summarizeGrowth([active, stalled, fresh], NOW);
    expect(report.cohorts.map((c) => c.week)).toEqual(['2026-11-30', '2026-11-09']);
    expect(report.cohorts[1]?.counts).toEqual({ inscrits: 2, ligne: 2, connecte: 1, valide: 1, publie: 1, active: 1, equipe: 1, abonne: 1 });
    expect(report.cohorts[1]?.medianHoursToFirstPost).toBe(48);
    expect(report.medianHoursToFirstPost).toBe(36);
    expect(report.trialsEnded).toBe(2);
    expect(report.trialConversion).toBe(0.5);
    // Sans origine connue, tout compte dans « autre ».
    expect(report.origins.find((row) => row.origin === 'autre')).toEqual({ origin: 'autre', signups: 3, connected: 2, active: 1, subscribed: 1 });
  });

  it('inscrits par origine (M16), dans un ordre fixe, même à zéro', () => {
    const report = summarizeGrowth(
      [
        base({ orgId: 'e1', origin: 'exemple', connectedAt: days(-19) }),
        base({ orgId: 'e2', origin: 'exemple', subscribed: true }),
        base({ orgId: 't', origin: 'testeur' }),
        base({ orgId: 'p', origin: 'parrainage', publishedInWindow: 3 }),
      ],
      NOW,
    );
    expect(report.origins).toEqual([
      { origin: 'exemple', signups: 2, connected: 1, active: 0, subscribed: 1 },
      { origin: 'testeur', signups: 1, connected: 0, active: 0, subscribed: 0 },
      { origin: 'parrainage', signups: 1, connected: 0, active: 1, subscribed: 0 },
      { origin: 'autre', signups: 0, connected: 0, active: 0, subscribed: 0 },
    ]);
  });

  it('santé : un impayé ou un compte muet sont à risque, une validation en retard est à surveiller', () => {
    expect(healthOf(base({ connectedAt: days(-19), publishedLast14Days: 3 }), NOW)).toMatchObject({ health: 'bonne', reasons: [] });
    expect(healthOf(base({ connectedAt: days(-19), publishedLast14Days: 0 }), NOW)).toMatchObject({ health: 'a_risque', reasons: ['Rien publié depuis 14 jours'] });
    expect(healthOf(base({ connectedAt: days(-19), publishedLast14Days: 2, pastDue: true, expiredAccounts: 2 }), NOW).reasons).toEqual(['Paiement en échec', '2 connexions LinkedIn à refaire']);
    expect(healthOf(base({ connectedAt: days(-19), publishedLast14Days: 2, overdueToValidate: 1, lastActivityAt: days(-30) }), NOW)).toMatchObject({
      health: 'a_surveiller',
      reasons: ['1 post à valider en retard', 'Aucune visite dans l’application depuis 14 jours'],
    });
  });
});

describe('jalons lus dans la base (M8)', () => {
  let db: Database;
  let admin: string;
  let trialOrg: string;

  beforeAll(async () => {
    db = await openTestDatabase();
    admin = await createUser(db, 'admin');
    await asSystem(db, async (trx) => {
      await trx.insertInto('platform_admins').values({ user_id: admin }).execute();
      await trx.insertInto('user_totp').values({ user_id: admin, secret_encrypted: Buffer.from('x'), confirmed_at: NOW }).execute();
    });
    // Pilote (sans essai) : exclu de la mesure.
    await createOrganization(db, { name: 'Pilote' });
    const org = await createOrganization(db, { name: 'Essai' });
    trialOrg = org.orgId;
    const workspaceId = org.workspaceIds[0] as string;
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ created_at: days(-10), trial_ends_at: days(4) }).where('id', '=', trialOrg).execute());
    const accountId = await createAccount(db, workspaceId);
    for (const n of [1, 2, 3]) await createPost(db, workspaceId, accountId, { status: 'publie', published_at: days(-10 + n), scheduled_at: days(-10 + n), external_post_urn: `urn:li:share:${n}` });
    await createPost(db, workspaceId, accountId, { status: 'a_valider', scheduled_at: days(-1) });
  });
  afterAll(() => closeTestDatabase(db));

  it('calcule l’entonnoir sur les seules organisations en essai', async () => {
    const report = await growthReport(db, admin, NOW);
    expect(report.total).toMatchObject({ inscrits: 1, connecte: 1, publie: 1, active: 1, abonne: 0 });
    expect(report.medianHoursToFirstPost).toBe(24);
    expect(report.trialConversion).toBeNull();
    expect(report.health).toEqual([expect.objectContaining({ orgId: trialOrg, health: 'a_surveiller', reasons: expect.arrayContaining(['1 post à valider en retard']) })]);
    expect(report.origins.find((row) => row.origin === 'autre')?.signups).toBe(1);
  });

  it('origine lue dans la base : outil gratuit, sinon parrainage, sinon « autre » (M16)', async () => {
    const fromTool = await createOrganization(db, { name: 'Depuis l’outil' });
    const referred = await createOrganization(db, { name: 'Filleul' });
    await asSystem(db, async (trx) => {
      await trx.updateTable('organizations').set({ created_at: days(-3), trial_ends_at: days(11), signup_source: 'testeur' }).where('id', '=', fromTool.orgId).execute();
      await trx.updateTable('organizations').set({ created_at: days(-3), trial_ends_at: days(11) }).where('id', '=', referred.orgId).execute();
      await trx.insertInto('referrals').values({ referrer_org_id: trialOrg, referred_org_id: referred.orgId }).execute();
    });
    const report = await growthReport(db, admin, NOW);
    expect(Object.fromEntries(report.origins.map((row) => [row.origin, row.signups]))).toEqual({ exemple: 0, testeur: 1, parrainage: 1, autre: 1 });
  });

  it('réservé au back-office', async () => {
    await expect(growthReport(db, await createUser(db, 'x'), NOW)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

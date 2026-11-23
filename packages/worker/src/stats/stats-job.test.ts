import { randomBytes } from 'node:crypto';
import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createAccount, createOrganization, createPost, openTestDatabase } from '@posts-auto/db/testing';
import { FakeLinkedInStats, type LinkedInStats } from '@posts-auto/linkedin';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TokenCipher } from '../secrets/token-cipher.ts';
import { runStatsTick } from './stats-job.ts';

let db: Database;
const cipher = new TokenCipher(new Map([['k1', randomBytes(32)]]), 'k1');
const NOW = new Date('2026-11-20T10:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

beforeAll(async () => {
  db = await openTestDatabase();
});
afterAll(() => closeTestDatabase(db));

async function connected(kind: 'profile' | 'page') {
  const org = await createOrganization(db);
  const workspaceId = org.workspaceIds[0] as string;
  const accountId = await createAccount(db, workspaceId, { kind, external_urn: kind === 'page' ? `urn:li:organization:${Date.now()}` : `urn:li:person:${Date.now()}` });
  await asSystem(db, (trx) =>
    trx
      .insertInto('social_tokens')
      .values({ account_id: accountId, workspace_id: workspaceId, oauth_client_id: 'app-a', access_token_enc: cipher.encrypt('TOKEN', accountId), scopes: [], expires_at: new Date(NOW.getTime() + 30 * 86_400_000) })
      .execute(),
  );
  return { workspaceId, accountId };
}

describe('statistiques LinkedIn (SUI-03)', () => {
  it('relevé à J+1 et J+7, une seule fois ; abonnés des pages une fois par jour', async () => {
    const { workspaceId, accountId } = await connected('page');
    const old = await createPost(db, workspaceId, accountId, { status: 'publie', scheduled_at: daysAgo(8), published_at: daysAgo(8), external_post_urn: 'urn:li:share:8' });
    const fresh = await createPost(db, workspaceId, accountId, { status: 'publie', scheduled_at: daysAgo(1.5), published_at: daysAgo(1.5), external_post_urn: 'urn:li:share:1' });
    const report = await runStatsTick({ db, stats: new FakeLinkedInStats(), cipher, clock: () => NOW });
    expect(report).toMatchObject({ captured: 2, unavailable: 0, followers: 1, errors: 0 });
    const rows = await asSystem(db, (trx) => trx.selectFrom('post_stats').select(['post_id', 'day_offset', 'available']).where('workspace_id', '=', workspaceId).orderBy('post_id').execute());
    expect(rows).toEqual(expect.arrayContaining([{ post_id: old, day_offset: 7, available: true }, { post_id: fresh, day_offset: 1, available: true }]));
    expect(await runStatsTick({ db, stats: new FakeLinkedInStats(), cipher, clock: () => NOW })).toMatchObject({ captured: 0, followers: 0 });
  });

  it('statistique refusée par LinkedIn : notée indisponible, rien d’inventé', async () => {
    const { workspaceId, accountId } = await connected('profile');
    await createPost(db, workspaceId, accountId, { status: 'publie', scheduled_at: daysAgo(2), published_at: daysAgo(2), external_post_urn: 'urn:li:share:2' });
    const none: LinkedInStats = { postStats: async () => null, followers: async () => null };
    expect(await runStatsTick({ db, stats: none, cipher, clock: () => NOW })).toMatchObject({ captured: 0, unavailable: 1 });
    const row = await asSystem(db, (trx) => trx.selectFrom('post_stats').selectAll().where('workspace_id', '=', workspaceId).executeTakeFirstOrThrow());
    expect(row).toMatchObject({ available: false, impressions: null, reactions: null });
  });

  it('profil en production : LinkedIn n’est pas interrogé, le post est noté indisponible', async () => {
    const { workspaceId, accountId } = await connected('profile');
    await createPost(db, workspaceId, accountId, { status: 'publie', scheduled_at: daysAgo(2), published_at: daysAgo(2), external_post_urn: 'urn:li:share:20' });
    let calls = 0;
    const counting: LinkedInStats = {
      postStats: async () => {
        calls += 1;
        return { impressions: 1, reactions: 1, comments: 1, shares: 1 };
      },
      followers: async () => null,
    };
    const report = await runStatsTick({ db, stats: counting, cipher, clock: () => NOW });
    expect(calls).toBe(0);
    expect(report.captured).toBe(0);
    const row = await asSystem(db, (trx) => trx.selectFrom('post_stats').selectAll().where('workspace_id', '=', workspaceId).executeTakeFirstOrThrow());
    expect(row).toMatchObject({ available: false, impressions: null });
  });

  it('page en production : les statistiques sont bien relevées', async () => {
    const { workspaceId, accountId } = await connected('page');
    await createPost(db, workspaceId, accountId, { status: 'publie', scheduled_at: daysAgo(2), published_at: daysAgo(2), external_post_urn: 'urn:li:share:21' });
    await runStatsTick({ db, stats: new FakeLinkedInStats(), cipher, clock: () => NOW, memberStats: 'unavailable' });
    const row = await asSystem(db, (trx) => trx.selectFrom('post_stats').selectAll().where('workspace_id', '=', workspaceId).executeTakeFirstOrThrow());
    expect(row.available).toBe(true);
    expect(row.impressions).not.toBeNull();
  });

  it('aucun chiffre de profil n’est gardé plus de 48 h ; ceux des pages restent', async () => {
    const profile = await connected('profile');
    const page = await connected('page');
    const profilePost = await createPost(db, profile.workspaceId, profile.accountId, { status: 'publie', scheduled_at: daysAgo(40), published_at: daysAgo(40), external_post_urn: 'urn:li:share:30' });
    const recentPost = await createPost(db, profile.workspaceId, profile.accountId, { status: 'publie', scheduled_at: daysAgo(41), published_at: daysAgo(41), external_post_urn: 'urn:li:share:31' });
    const pagePost = await createPost(db, page.workspaceId, page.accountId, { status: 'publie', scheduled_at: daysAgo(40), published_at: daysAgo(40), external_post_urn: 'urn:li:share:32' });
    const numbers = { day_offset: 1, available: true, impressions: 100, reactions: 5, comments: 1, shares: 1 };
    await asSystem(db, (trx) =>
      trx
        .insertInto('post_stats')
        .values([
          // 43 h : la passe suivante (6 h plus tard) arriverait après la limite de 48 h.
          { ...numbers, post_id: profilePost, workspace_id: profile.workspaceId, captured_at: daysAgo(43 / 24) },
          { ...numbers, post_id: recentPost, workspace_id: profile.workspaceId, captured_at: daysAgo(1) },
          { ...numbers, post_id: pagePost, workspace_id: page.workspaceId, captured_at: daysAgo(3) },
        ])
        .execute(),
    );
    await runStatsTick({ db, stats: new FakeLinkedInStats(), cipher, clock: () => NOW });
    const read = (id: string) => asSystem(db, (trx) => trx.selectFrom('post_stats').select(['available', 'impressions']).where('post_id', '=', id).executeTakeFirstOrThrow());
    expect(await read(profilePost)).toEqual({ available: false, impressions: null });
    expect(await read(recentPost)).toEqual({ available: true, impressions: 100 });
    expect(await read(pagePost)).toEqual({ available: true, impressions: 100 });
  });

  it('démonstration : les profils gardent leurs chiffres simulés', async () => {
    const { workspaceId, accountId } = await connected('profile');
    await createPost(db, workspaceId, accountId, { status: 'publie', scheduled_at: daysAgo(2), published_at: daysAgo(2), external_post_urn: 'urn:li:share:40' });
    expect(await runStatsTick({ db, stats: new FakeLinkedInStats(), cipher, clock: () => NOW, memberStats: 'simulated' })).toMatchObject({ captured: 1 });
  });
});

import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { FakeLinkedInStats, type LinkedInStats, MEMBER_ANALYTICS_SCOPE } from '@posts-auto/linkedin';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { exportPosts } from './dashboard.ts';
import { monthlyOverview } from './monthly.ts';
import { PROFILE_STATS_POSTS, forgetProfileFigures, liveProfileFigures, liveProfileTotals } from './profile-stats.ts';

const cipher = { encrypt: (p: string, b: string) => Buffer.from(`${b}|${p}`), decrypt: (payload: Uint8Array) => Buffer.from(payload).toString().split('|')[1] as string };
const NOW = new Date('2026-12-09T10:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

/** Statistiques simulées qui comptent les appels faits à LinkedIn. */
function countingStats(inner: LinkedInStats = new FakeLinkedInStats()) {
  const calls = { totals: 0, posts: 0 };
  const stats: LinkedInStats = {
    postStats: (input) => inner.postStats(input),
    followers: (input) => inner.followers(input),
    memberTotals: async (input) => {
      calls.totals += 1;
      return (await inner.memberTotals?.(input)) ?? null;
    },
    memberPostFigures: async (input) => {
      calls.posts += 1;
      return (await inner.memberPostFigures?.(input)) ?? null;
    },
  };
  return { stats, calls };
}

let db: Database;
let workspaceId: string;
let holder: string;
let delegate: string;
let viewerDelegate: string;
let editor: string;
let admin: string;
let profile: string;
let page: string;
let noScope: string;
let expired: string;
let noToken: string;

async function token(accountId: string, values: { scopes?: string[]; expiresAt?: Date; revokedAt?: Date | null } = {}) {
  await asSystem(db, (trx) =>
    trx
      .insertInto('social_tokens')
      .values({
        account_id: accountId,
        workspace_id: workspaceId,
        oauth_client_id: 'a',
        access_token_enc: cipher.encrypt(`T-${accountId}`, accountId),
        scopes: values.scopes ?? ['openid', 'profile', 'w_member_social', MEMBER_ANALYTICS_SCOPE],
        expires_at: values.expiresAt ?? new Date(NOW.getTime() + 30 * 86_400_000),
        revoked_at: values.revokedAt ?? null,
      })
      .execute(),
  );
}

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  workspaceId = org.workspaceIds[0] as string;
  holder = await createUser(db, 'm5-titulaire');
  delegate = await createUser(db, 'm5-delegue');
  viewerDelegate = await createUser(db, 'm5-lecteur-delegue');
  editor = await createUser(db, 'm5-editeur');
  admin = await createUser(db, 'm5-admin');
  await addMember(db, workspaceId, holder, 'contributor');
  await addMember(db, workspaceId, delegate, 'editor');
  await addMember(db, workspaceId, viewerDelegate, 'viewer');
  await addMember(db, workspaceId, editor, 'editor');
  await addMember(db, workspaceId, admin, 'admin');
  profile = await createAccount(db, workspaceId, { holder_user_id: holder, display_name: 'Profil du titulaire' });
  page = await createAccount(db, workspaceId, { kind: 'page', external_urn: 'urn:li:organization:5', display_name: 'Page' });
  noScope = await createAccount(db, workspaceId, { holder_user_id: holder, display_name: 'Profil sans permission' });
  expired = await createAccount(db, workspaceId, { holder_user_id: holder, display_name: 'Profil expiré' });
  noToken = await createAccount(db, workspaceId, { holder_user_id: holder, display_name: 'Profil sans connexion' });
  await asSystem(db, (trx) =>
    trx
      .insertInto('account_delegates')
      .values([
        { account_id: profile, workspace_id: workspaceId, user_id: delegate },
        { account_id: profile, workspace_id: workspaceId, user_id: viewerDelegate },
      ])
      .execute(),
  );
  await token(profile);
  await token(page);
  await token(noScope, { scopes: ['openid', 'profile', 'w_member_social'] });
  await token(expired, { expiresAt: daysAgo(1) });
  for (let i = 0; i < PROFILE_STATS_POSTS + 2; i += 1) {
    await createPost(db, workspaceId, profile, { status: 'publie', scheduled_at: daysAgo(i + 1), published_at: daysAgo(i + 1), external_post_urn: `urn:li:share:m5-${i}`, body: `Post numéro ${i}\nSuite du texte.` });
  }
  // Pas encore publié sur LinkedIn : jamais lu.
  await createPost(db, workspaceId, profile, { status: 'a_valider', scheduled_at: daysAgo(-2) });
});
afterAll(() => closeTestDatabase(db));
beforeEach(() => forgetProfileFigures());

describe('statistiques d’un profil lues en direct (M5, D1)', () => {
  it('titulaire et délégué : totaux sur 30 jours et chiffres des derniers posts publiés', async () => {
    const { stats } = countingStats();
    const result = await liveProfileFigures(db, { stats, cipher }, holder, profile, NOW);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.totals?.impressions).toBeGreaterThan(0);
    expect(result.posts).toHaveLength(PROFILE_STATS_POSTS);
    expect(result.posts[0]).toMatchObject({ excerpt: 'Post numéro 0', impressions: expect.any(Number), reactions: expect.any(Number) });
    expect((await liveProfileFigures(db, { stats, cipher }, delegate, profile, NOW)).status).toBe('ok');
  });

  it('R-M5-b : ni l’éditeur, ni l’administrateur non délégués, ni un lecteur délégué ne voient rien', async () => {
    const { stats, calls } = countingStats();
    for (const user of [editor, admin, viewerDelegate]) expect(await liveProfileFigures(db, { stats, cipher }, user, profile, NOW)).toEqual({ status: 'hidden' });
    // Le cache ne contourne pas les droits.
    await liveProfileFigures(db, { stats, cipher }, holder, profile, NOW);
    expect(await liveProfileFigures(db, { stats, cipher }, editor, profile, NOW)).toEqual({ status: 'hidden' });
    expect(await liveProfileFigures(db, { stats, cipher }, admin, page, NOW)).toEqual({ status: 'hidden' });
    expect(calls.totals).toBe(1);
  });

  it('connexion absente, expirée ou sans la permission de LinkedIn', async () => {
    const { stats, calls } = countingStats();
    expect(await liveProfileFigures(db, { stats, cipher }, holder, noToken, NOW)).toEqual({ status: 'reconnect' });
    expect(await liveProfileFigures(db, { stats, cipher }, holder, expired, NOW)).toEqual({ status: 'reconnect' });
    expect(await liveProfileFigures(db, { stats, cipher }, holder, noScope, NOW)).toEqual({ status: 'permission' });
    expect(calls).toEqual({ totals: 0, posts: 0 });
  });

  it('LinkedIn en panne : indisponible, et la lecture suivante réessaie', async () => {
    const down: LinkedInStats = {
      postStats: async () => null,
      followers: async () => null,
      memberTotals: async () => Promise.reject(new Error('503')),
      memberPostFigures: async () => null,
    };
    expect(await liveProfileFigures(db, { stats: down, cipher }, holder, profile, NOW)).toEqual({ status: 'unavailable' });
    await new Promise((resolve) => setImmediate(resolve));
    expect((await liveProfileFigures(db, { stats: countingStats().stats, cipher }, holder, profile, NOW)).status).toBe('ok');
  });

  it('cache en mémoire de quelques minutes : LinkedIn n’est pas rappelé à chaque rechargement', async () => {
    const { stats, calls } = countingStats();
    await liveProfileFigures(db, { stats, cipher }, holder, profile, NOW);
    await liveProfileFigures(db, { stats, cipher }, delegate, profile, new Date(NOW.getTime() + 60_000));
    expect(calls).toEqual({ totals: 1, posts: PROFILE_STATS_POSTS });
    await liveProfileFigures(db, { stats, cipher }, holder, profile, new Date(NOW.getTime() + 16 * 60_000));
    expect(calls.totals).toBe(2);
  });

  it('R-M5-c et R-M5-d : rien n’est écrit en base ; ni l’export ni le bilan du mois ne contiennent ces chiffres', async () => {
    const count = () => asSystem(db, (trx) => trx.selectFrom('post_stats').select((eb) => eb.fn.countAll<string>().as('n')).where('workspace_id', '=', workspaceId).executeTakeFirstOrThrow());
    const before = await count();
    await liveProfileFigures(db, { stats: new FakeLinkedInStats(), cipher }, holder, profile, NOW);
    await liveProfileTotals(db, { stats: new FakeLinkedInStats(), cipher }, holder, workspaceId, NOW);
    expect(await count()).toEqual(before);
    expect(Number(before.n)).toBe(0);
    const overview = await monthlyOverview(db, holder, workspaceId, NOW);
    expect(overview.totals).toMatchObject({ impressions: 0, reactions: 0, withStats: 0 });
    const exported = await exportPosts(db, holder, workspaceId);
    expect(JSON.stringify(exported.rows)).not.toMatch(/impression|reaction|membersReached/i);
  });

  it('formule sans statistiques : rien n’est lu', async () => {
    const other = await createOrganization(db);
    const ws = other.workspaceIds[0] as string;
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: daysAgo(3) }).where('id', '=', other.orgId).execute());
    const account = await createAccount(db, ws, { holder_user_id: other.ownerId });
    const { stats, calls } = countingStats();
    expect(await liveProfileFigures(db, { stats, cipher }, other.ownerId, account, NOW)).toEqual({ status: 'not_included' });
    expect(calls.totals).toBe(0);
  });
});

describe('accueil : totaux des profils visibles (M5)', () => {
  it('le titulaire voit ses profils, son profil connecté d’abord ; les pages n’y figurent pas', async () => {
    const totals = await liveProfileTotals(db, { stats: new FakeLinkedInStats(), cipher }, holder, workspaceId, NOW);
    expect(totals.map((t) => t.accountId).sort()).toEqual([profile, noScope, expired, noToken].sort());
    const own = totals.find((t) => t.accountId === profile);
    expect(own?.result).toMatchObject({ status: 'ok', totals: { impressions: expect.any(Number), membersReached: expect.any(Number) }, posts: [] });
    expect(totals.find((t) => t.accountId === noScope)?.result).toEqual({ status: 'permission' });
  });

  it('délégué : le seul profil délégué ; éditeur non délégué : aucun', async () => {
    expect((await liveProfileTotals(db, { stats: new FakeLinkedInStats(), cipher }, delegate, workspaceId, NOW)).map((t) => t.accountId)).toEqual([profile]);
    expect(await liveProfileTotals(db, { stats: new FakeLinkedInStats(), cipher }, editor, workspaceId, NOW)).toEqual([]);
    expect(await liveProfileTotals(db, { stats: new FakeLinkedInStats(), cipher }, viewerDelegate, workspaceId, NOW)).toEqual([]);
  });
});

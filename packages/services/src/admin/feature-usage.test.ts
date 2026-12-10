import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError } from '../errors.ts';
import { featureUsage } from './feature-usage.ts';

const NOW = new Date('2026-12-10T09:00:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

let db: Database;
let admin: string;

beforeAll(async () => {
  db = await openTestDatabase();
  admin = await createUser(db, 'admin');
  await asSystem(db, async (trx) => {
    await trx.insertInto('platform_admins').values({ user_id: admin }).execute();
    await trx.insertInto('user_totp').values({ user_id: admin, secret_encrypted: Buffer.from('x'), confirmed_at: NOW }).execute();
  });

  const org = await createOrganization(db, { name: 'Mesurée' });
  const ws = org.workspaceIds[0] as string;
  const holder = await createUser(db, 'titulaire');
  const quiet = await createUser(db, 'silencieux');
  const profile = await createAccount(db, ws, { display_name: 'Profil', holder_user_id: holder });
  const optedOut = await createAccount(db, ws, { display_name: 'Sans question', holder_user_id: quiet });
  const page = await createAccount(db, ws, { display_name: 'Page', kind: 'page' });

  // Question de la semaine : le second titulaire a coupé la question (M3).
  const asDelivered = await createPost(db, ws, profile, { scheduled_at: days(-29), status: 'publie', decided_at: days(-5), published_at: days(-4), external_post_urn: 'urn:li:share:1' });
  const edited = await createPost(db, ws, profile, { scheduled_at: days(-28), status: 'valide', decided_at: days(-3) });
  const pending = await createPost(db, ws, page, { scheduled_at: days(-27), status: 'a_valider' });
  const source = await createPost(db, ws, page, { scheduled_at: days(-26), status: 'publie', decided_at: days(-10), published_at: days(-9), external_post_urn: 'urn:li:share:2' });
  const relayOk = await createPost(db, ws, profile, { scheduled_at: days(-25), status: 'valide', reshare_of_post_id: source, created_at: days(-8), decided_at: days(-7) });
  await createPost(db, ws, optedOut, { scheduled_at: days(-24), status: 'refuse', reshare_of_post_id: source, created_at: days(-8) });
  await createPost(db, ws, profile, { scheduled_at: days(-23), status: 'a_valider', reshare_of_post_id: source, created_at: days(-8) });

  await asSystem(db, async (trx) => {
    await trx.insertInto('notification_prefs').values({ user_id: quiet, kind: 'question_semaine', email: false }).execute();
    const idea = await trx.insertInto('ideas').values({ workspace_id: ws, title: 'Réponse', origin: 'team', status: 'used' }).returning('id').executeTakeFirstOrThrow();
    await trx.updateTable('posts').set({ idea_id: idea.id }).where('id', '=', asDelivered).execute();
    await trx
      .insertInto('weekly_prompts')
      .values([
        { account_id: profile, workspace_id: ws, week: '2026-11-30', question: 'Q1', idea_id: idea.id, answered_at: days(-6), answered_by: holder },
        { account_id: profile, workspace_id: ws, week: '2026-11-23', question: 'Q2', dismissed_at: days(-12) },
        { account_id: profile, workspace_id: ws, week: '2026-10-05', question: 'Q3', answered_at: days(-60), answered_by: holder },
      ])
      .execute();
    // Validés par une personne ; le second a été corrigé (deuxième version).
    for (const postId of [asDelivered, edited, relayOk]) {
      await trx.insertInto('post_status_history').values({ workspace_id: ws, post_id: postId, from_status: 'a_valider', to_status: 'valide', actor_kind: 'user', actor_user_id: holder }).execute();
    }
    await trx.insertInto('post_versions').values({ workspace_id: ws, post_id: edited, revision: 2, body: 'Corrigé.', author_kind: 'user', author_user_id: holder }).execute();
    void pending;

    // Assistant IA : deux connexions, une utilisée ce mois-ci, une révoquée.
    await trx.insertInto('mcp_clients').values({ id: 'rc_testclient0123456789ab', name: 'Claude', auth_method: 'none', redirect_uris: ['https://claude.ai/cb'] }).execute();
    const grant = (user: string, n: number, lastUsed: Date | null, revoked: Date | null = null) => ({
      client_id: 'rc_testclient0123456789ab',
      user_id: user,
      workspace_id: ws,
      access_hash: `a${n}`.padEnd(64, '0'),
      refresh_hash: `r${n}`.padEnd(64, '0'),
      access_expires_at: days(1),
      refresh_expires_at: days(30),
      last_used_at: lastUsed,
      revoked_at: revoked,
    });
    await trx.insertInto('mcp_grants').values([grant(holder, 1, days(-2)), grant(holder, 2, days(-45)), grant(quiet, 3, days(-1), days(-1))]).execute();
  });

  // Posts d'exemple (recette du 04/12) : deux inscriptions, l'une avec exemples, connectée en 6 h.
  const withSamples = await createOrganization(db, { name: 'Avec exemples' });
  const without = await createOrganization(db, { name: 'Sans exemples' });
  await asSystem(db, async (trx) => {
    await trx.updateTable('organizations').set({ created_at: days(-3), trial_ends_at: days(11) }).where('id', 'in', [withSamples.orgId, without.orgId]).execute();
    await trx.updateTable('workspaces').set({ sample_posts: JSON.stringify([{ body: 'Exemple', summary: 'Exemple' }]) }).where('id', '=', withSamples.workspaceIds[0] as string).execute();
  });
  await createAccount(db, withSamples.workspaceIds[0] as string, { created_at: new Date(days(-3).getTime() + 6 * 3_600_000) });
});
afterAll(() => closeTestDatabase(db));

describe('usage des fonctions (back-office › Croissance)', () => {
  it('question, validations telles quelles, relais, assistant et posts d’exemple', async () => {
    const usage = await featureUsage(db, admin, NOW);
    expect(usage.weeklyQuestion).toEqual({ profiles: 1, answered: 1, dismissed: 1, answerRate: 0.25, answers12Weeks: 2, answersPosted: 1 });
    expect(usage.validation).toEqual({ validated: 2, asDelivered: 1 });
    expect(usage.relays).toEqual({ proposed: 3, validated: 1, refused: 1, pending: 1 });
    expect(usage.assistant).toEqual({ connected: 2, used: 1, people: 1 });
    expect(usage.starterSamples.withSamples).toEqual({ orgs: 1, connected: 1, medianHoursToConnect: 6 });
    expect(usage.starterSamples.without).toEqual({ orgs: 1, connected: 0, medianHoursToConnect: null });
  });

  it('réservé au back-office', async () => {
    await expect(featureUsage(db, await createUser(db, 'curieux'), NOW)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

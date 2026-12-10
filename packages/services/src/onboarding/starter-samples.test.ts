import { FakeModel } from '@posts-auto/ai';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaWriter } from '../exchange/exchange.ts';
import { SafeFetchError } from '../net/safe-fetch.ts';
import { getOnboarding } from './onboarding.ts';
import { adoptStarterSamples, writeStarterSamples } from './starter-samples.ts';

let db: Database;
let workspaceId: string;
let owner: string;
let holder: string;
const NOW = new Date();
const DAY = 86_400_000;
const media: MediaWriter = { write: async () => undefined };

const SITE = `<html><head><title>Atelier Sûr — prévention</title></head>
<body><h1>Atelier Sûr</h1><p>Formations SST, travail en hauteur et habilitation électrique pour les PME du bâtiment.</p></body></html>`;
const site = async (url: string) => ({ text: SITE, url });

const setWebsite = (ws: string, website: string | null) => asSystem(db, (trx) => trx.updateTable('workspaces').set({ website }).where('id', '=', ws).execute());
const samplesOf = (ws: string) =>
  asSystem(db, (trx) => trx.selectFrom('workspaces').select(['sample_posts', 'sample_posts_tried_at', 'sample_posts_adopted_at']).where('id', '=', ws).executeTakeFirstOrThrow());

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  workspaceId = org.workspaceIds[0] as string;
  owner = org.ownerId;
  holder = await createUser(db, 'titulaire-exemples');
  await addMember(db, workspaceId, owner, 'admin');
  await addMember(db, workspaceId, holder, 'editor');
});
afterAll(() => closeTestDatabase(db));

describe('posts d’exemple avant la connexion', () => {
  it('sans site : rien n’est rédigé ni annoncé', async () => {
    const model = new FakeModel();
    const report = await writeStarterSamples(db, model, NOW, { fetcher: site });
    expect(report.written).not.toContain(workspaceId);
    expect(model.calls).toHaveLength(0);
    expect((await getOnboarding(db, owner, workspaceId)).starterSamples).toEqual({ posts: [], writing: false, adopted: false });
  });

  it('site connu : annoncés pendant la rédaction, puis trois exemples hors quota, une seule fois', async () => {
    await setWebsite(workspaceId, 'www.atelier-sur.example');
    expect((await getOnboarding(db, owner, workspaceId)).starterSamples.writing).toBe(true);

    const model = new FakeModel();
    const fetched: string[] = [];
    const report = await writeStarterSamples(db, model, NOW, { fetcher: async (url) => (fetched.push(url), site(url)) });
    expect(report.written).toContain(workspaceId);
    expect(fetched).toContain('https://www.atelier-sur.example');
    expect(model.calls.filter((call) => call.task.startsWith('Rédige trois posts LinkedIn d'))).toHaveLength(1);

    const onboarding = await getOnboarding(db, owner, workspaceId);
    expect(onboarding.starterSamples.posts).toHaveLength(3);
    expect(onboarding.starterSamples.writing).toBe(false);
    expect(onboarding.starterSamples.posts[0]?.body).toContain('exemple n°1');

    const usage = await asSystem(db, (trx) => trx.selectFrom('ai_usage').select(['purpose', 'counted_in_quota']).where('workspace_id', '=', workspaceId).execute());
    expect(usage).toEqual([{ purpose: 'write', counted_in_quota: false }]);
    const audit = await asSystem(db, (trx) => trx.selectFrom('audit_log').select(['action', 'actor_kind']).where('workspace_id', '=', workspaceId).execute());
    expect(audit).toContainEqual({ action: 'posts_exemple.rediges', actor_kind: 'system' });
    // Aucun post : les exemples ne sont ni à valider ni publiables avant la connexion.
    expect(await asSystem(db, (trx) => trx.selectFrom('posts').select('id').where('workspace_id', '=', workspaceId).execute())).toEqual([]);

    const again = new FakeModel();
    expect((await writeStarterSamples(db, again, new Date(NOW.getTime() + 2 * DAY), { fetcher: site })).written).not.toContain(workspaceId);
    expect(again.calls).toHaveLength(0);
  });

  it('site illisible : l’essai est daté et retenté le lendemain seulement', async () => {
    const ws = (await createOrganization(db)).workspaceIds[0] as string;
    await setWebsite(ws, 'injoignable.example');
    const broken = async () => {
      throw new SafeFetchError('interdite', 'Adresse interdite.');
    };
    const first = await writeStarterSamples(db, new FakeModel(), NOW, { fetcher: broken });
    expect(first.failed).toContainEqual({ workspaceId: ws, reason: 'site_illisible' });
    expect((await samplesOf(ws)).sample_posts_tried_at).toEqual(NOW);

    const sameDay = await writeStarterSamples(db, new FakeModel(), new Date(NOW.getTime() + 3_600_000), { fetcher: site });
    expect(sameDay.written).not.toContain(ws);
    const nextDay = await writeStarterSamples(db, new FakeModel(), new Date(NOW.getTime() + DAY + 60_000), { fetcher: site });
    expect(nextDay.written).toContain(ws);
  });

  it('IA indisponible (essai terminé) : l’espace est retenté le lendemain et ne bloque pas les suivants', async () => {
    const at = new Date(NOW.getTime() + 10 * DAY);
    const expired: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const org = await createOrganization(db);
      const ws = org.workspaceIds[0] as string;
      await setWebsite(ws, `fin-essai-${i}.example`);
      await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: new Date(at.getTime() - DAY) }).where('id', '=', org.orgId).execute());
      expired.push(ws);
    }
    const fresh = (await createOrganization(db)).workspaceIds[0] as string;
    await setWebsite(fresh, 'nouveau.example');
    const model = new FakeModel();
    const passes = [await writeStarterSamples(db, model, at, { fetcher: site }), await writeStarterSamples(db, model, at, { fetcher: site })];
    expect(passes.flatMap((pass) => pass.written)).toContain(fresh);
    for (const ws of expired) expect((await samplesOf(ws)).sample_posts_tried_at).toEqual(at);
  });

  it('compte déjà connecté ou démarrage fermé : pas d’exemples', async () => {
    const connected = (await createOrganization(db)).workspaceIds[0] as string;
    await setWebsite(connected, 'connecte.example');
    await createAccount(db, connected);
    const closed = (await createOrganization(db)).workspaceIds[0] as string;
    await setWebsite(closed, 'ferme.example');
    await asSystem(db, (trx) => trx.updateTable('workspaces').set({ onboarding_done_at: NOW }).where('id', '=', closed).execute());
    const report = await writeStarterSamples(db, new FakeModel(), NOW, { fetcher: site });
    expect(report.written).not.toContain(connected);
    expect(report.written).not.toContain(closed);
  });

  it('à la connexion : chaque exemple devient une demande pour le compte, au nom de son titulaire, une seule fois', async () => {
    expect((await adoptStarterSamples(db, media, NOW)).adopted.map((a) => a.workspaceId)).not.toContain(workspaceId);

    const account = await createAccount(db, workspaceId, { display_name: 'Profil du titulaire', holder_user_id: holder });
    const report = await adoptStarterSamples(db, media, NOW);
    expect(report.adopted).toContainEqual({ workspaceId, requests: 3 });

    const requests = await asSystem(db, (trx) =>
      trx
        .selectFrom('post_requests as r')
        .innerJoin('request_accounts as ra', 'ra.request_id', 'r.id')
        .select(['r.created_by', 'r.raw_text', 'ra.account_id'])
        .where('r.workspace_id', '=', workspaceId)
        .execute(),
    );
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request).toMatchObject({ created_by: holder, account_id: account });
      expect(request.raw_text).toContain('Post d’exemple rédigé au démarrage');
    }
    expect((await samplesOf(workspaceId)).sample_posts_adopted_at).toEqual(NOW);
    expect((await getOnboarding(db, owner, workspaceId)).starterSamples.adopted).toBe(true);

    expect((await adoptStarterSamples(db, media, new Date(NOW.getTime() + 60_000))).adopted.map((a) => a.workspaceId)).not.toContain(workspaceId);
    const audit = await asSystem(db, (trx) => trx.selectFrom('audit_log').select('details').where('workspace_id', '=', workspaceId).where('action', '=', 'posts_exemple.adoptes').execute());
    expect(audit).toHaveLength(1);
  });
});

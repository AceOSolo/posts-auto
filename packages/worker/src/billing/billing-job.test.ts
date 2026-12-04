import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createAccount, openTestDatabase } from '@posts-auto/db/testing';
import { FakeBilling, applyBillingEvent, confirmSignup, requestSignup } from '@posts-auto/services';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadArticles } from '../generation/load.ts';
import { MemoryMediaStore } from '../media/media-store.ts';
import { runSourcesTick } from '../sources/sources-job.ts';
import { loadVisualContext } from '../visuals/prepare.ts';
import { runBillingTick } from './billing-job.ts';

let db: Database;
let owner: string;
let workspaceId: string;
let orgId: string;
const NOW = new Date('2026-11-20T10:00:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const provider = new FakeBilling('http://localhost:3001');
const media = new MemoryMediaStore();

beforeAll(async () => {
  db = await openTestDatabase();
  const request = await requestSignup(db, { termsAccepted: true, email: 'factu@exemple.fr', fullName: 'Factu', orgName: 'Factu SARL', orgKind: 'entreprise' }, NOW);
  if (request.kind !== 'confirm') throw new Error(request.kind);
  const outcome = await confirmSignup(db, request.token, NOW);
  if (!outcome.ok) throw new Error('inscription');
  owner = outcome.session.userId;
  workspaceId = outcome.workspaceId;
  orgId = (await asSystem(db, (trx) => trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow())).org_id;
  await createAccount(db, workspaceId);
  await createAccount(db, workspaceId);
  await asSystem(db, (trx) => trx.updateTable('plans').set({ stripe_price_monthly: 'price_job' }).where('key', '=', 'essentiel').execute());
  await applyBillingEvent(
    db,
    {
      kind: 'subscription',
      eventId: 'evt_job_1',
      orgId,
      customerId: 'cus_job',
      subscriptionId: 'sub_job',
      priceId: 'price_job',
      quantity: 1,
      status: 'active',
      interval: 'month',
      periodStart: NOW,
      periodEnd: days(30),
      cancelAtPeriodEnd: false,
    },
    NOW,
  );
});
afterAll(() => closeTestDatabase(db));

const notificationsOf = (kind: string) =>
  asSystem(db, (trx) => trx.selectFrom('notifications').select(['user_id', 'channel', 'payload']).where('kind', '=', kind).where('workspace_id', '=', workspaceId).execute());

describe('tâche de facturation', () => {
  it('quantité, alertes de quota et relances d’impayé', async () => {
    await asSystem(db, (trx) =>
      trx
        .insertInto('ai_usage')
        .values(Array.from({ length: 26 }, () => ({ workspace_id: workspaceId, provider: 'p', model: 'm', purpose: 'write' as const, kind: 'text' as const, counted_in_quota: true, at: NOW })))
        .execute(),
    );
    const first = await runBillingTick({ db, provider, media, clock: () => NOW });
    expect(first).toEqual({ quantities: 1, dunning: 0, trialReminders: 0, trialNudges: 0, usageAlerts: 1, purged: [] });
    expect(provider.quantities.get('sub_job')).toBe(2);
    const alerts = await notificationsOf('quota_alerte');
    expect(alerts.map((n) => n.channel).sort()).toEqual(['email', 'in_app']);
    expect(alerts[0]?.user_id).toBe(owner);

    await applyBillingEvent(db, { kind: 'payment_failed', eventId: 'evt_job_2', subscriptionId: 'sub_job' }, NOW);
    expect(await runBillingTick({ db, provider, media, clock: () => days(3) })).toMatchObject({ dunning: 1, usageAlerts: 0 });
    expect((await notificationsOf('impaye')).map((n) => (n.payload as { step: string }).step)).toEqual(['j3', 'j3']);
    // Sans fournisseur configuré, le reste tourne quand même.
    expect(await runBillingTick({ db, provider: null, media, clock: () => days(4) })).toEqual({ quantities: 0, dunning: 0, trialReminders: 0, trialNudges: 0, usageAlerts: 0, purged: [] });
  });

  it('annonce la fin de l’essai à J-3, à J-1 et le jour même, une seule fois chacun', async () => {
    const request = await requestSignup(db, { email: 'fin-essai@exemple.fr', fullName: 'Fin Essai', orgName: 'Fin Essai SARL', orgKind: 'entreprise', termsAccepted: true }, NOW);
    if (request.kind !== 'confirm') throw new Error(request.kind);
    const outcome = await confirmSignup(db, request.token, NOW);
    if (!outcome.ok) throw new Error('inscription');
    const ws = outcome.workspaceId;
    const steps = async () =>
      (await asSystem(db, (trx) => trx.selectFrom('notifications').select('payload').where('kind', '=', 'fin_essai').where('workspace_id', '=', ws).where('channel', '=', 'email').orderBy('created_at').execute())).map(
        (n) => (n.payload as { step: string }).step,
      );
    await runBillingTick({ db, provider: null, media, clock: () => days(10) });
    expect(await steps()).toEqual([]);
    await runBillingTick({ db, provider: null, media, clock: () => days(11.5) });
    await runBillingTick({ db, provider: null, media, clock: () => days(11.6) });
    expect(await steps()).toEqual(['j3']);
    await runBillingTick({ db, provider: null, media, clock: () => days(13.5) });
    expect(await steps()).toEqual(['j3', 'j1']);
    await runBillingTick({ db, provider: null, media, clock: () => days(14.1) });
    await runBillingTick({ db, provider: null, media, clock: () => days(14.2) });
    expect(await steps()).toEqual(['j3', 'j1', 'fin']);
  });

  it('un pack d’images augmente les images que la rédaction peut générer ; la formule limite la veille', async () => {
    const request = await requestSignup(db, { email: 'pack-worker@exemple.fr', fullName: 'Pack', orgName: 'Pack SARL', orgKind: 'entreprise', termsAccepted: true }, NOW);
    if (request.kind !== 'confirm') throw new Error(request.kind);
    const outcome = await confirmSignup(db, request.token, NOW);
    if (!outcome.ok) throw new Error('inscription');
    const ws = outcome.workspaceId;
    const org = (await asSystem(db, (trx) => trx.selectFrom('workspaces').select('org_id').where('id', '=', ws).executeTakeFirstOrThrow())).org_id;
    await createAccount(db, ws);
    await applyBillingEvent(
      db,
      { kind: 'subscription', eventId: 'evt_pack_ws', orgId: org, customerId: 'cus_pack_ws', subscriptionId: 'sub_pack_ws', priceId: 'price_job', quantity: 1, status: 'active', interval: 'month', periodStart: NOW, periodEnd: days(30), cancelAtPeriodEnd: false },
      NOW,
    );
    const imagesLeft = async () => (await asSystem(db, (trx) => loadVisualContext(trx, media, ws, NOW))).imagesLeft;
    const before = await imagesLeft();
    await applyBillingEvent(db, { kind: 'pack_paid', eventId: 'evt_pack_img', workspaceId: ws, offerKey: 'pack-images', userId: null, ref: 'cs_pack_img' }, NOW);
    expect(await imagesLeft()).toBe(before + 20);

    // Essentiel ne comprend pas la veille : aucune relève, aucun article proposé à la rédaction.
    await asSystem(db, (trx) => trx.insertInto('content_sources').values({ workspace_id: ws, url: 'https://exemple.fr/flux-essentiel.xml', label: 'Flux' }).execute());
    const fetched: string[] = [];
    await runSourcesTick({ db, clock: () => NOW, fetcher: async (url) => (fetched.push(url), '<rss version="2.0"><channel></channel></rss>') });
    expect(fetched).not.toContain('https://exemple.fr/flux-essentiel.xml');
    expect(await asSystem(db, (trx) => loadArticles(trx, ws, NOW))).toEqual([]);
  });
});

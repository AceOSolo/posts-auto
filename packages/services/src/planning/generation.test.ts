import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allowanceForWorkspace } from '../billing/allowance.ts';
import { ForbiddenError, NotFoundError } from '../errors.ts';
import { reportContent } from '../posts/content-reports.ts';
import { getPostDetail } from '../posts/post-queries.ts';
import { configureGeneration, generationStatus, getGenerationRun, requestGeneration } from './generation.ts';

let db: Database;
let workspaceId: string;
let accountId: string;
const people = { admin: '', editor: '', contributor: '', viewer: '', stranger: '' };
const NOW = new Date('2026-11-16T09:00:00Z');

beforeAll(async () => {
  db = await openTestDatabase();
  workspaceId = (await createOrganization(db)).workspaceIds[0] as string;
  const other = (await createOrganization(db)).workspaceIds[0] as string;
  for (const name of Object.keys(people) as (keyof typeof people)[]) people[name] = await createUser(db, name);
  await addMember(db, workspaceId, people.admin, 'admin');
  await addMember(db, workspaceId, people.editor, 'editor');
  await addMember(db, workspaceId, people.contributor, 'contributor');
  await addMember(db, workspaceId, people.viewer, 'viewer');
  await addMember(db, other, people.stranger, 'admin');
  accountId = await createAccount(db, workspaceId, { display_name: 'JP' });
  await asSystem(db, (trx) => trx.insertInto('editorial_lines').values({ workspace_id: workspaceId, version: 1, rules: '{}' }).execute());
});
afterAll(() => closeTestDatabase(db));

describe('pilotage de la rédaction (GEN-01, GEN-11)', () => {
  it('droits : l’éditeur lance, l’administrateur programme, le lecteur consulte', async () => {
    expect(await generationStatus(db, people.editor, workspaceId, NOW)).toMatchObject({ canLaunch: true, canConfigure: false, autoGeneration: false, cron: '30 7 * * 1', running: false, runs: [] });
    expect(await generationStatus(db, people.admin, workspaceId, NOW)).toMatchObject({ canLaunch: true, canConfigure: true });
    expect(await generationStatus(db, people.viewer, workspaceId, NOW)).toMatchObject({ canLaunch: false, canConfigure: false });
    await expect(generationStatus(db, people.stranger, workspaceId, NOW)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('« Lancer la rédaction » note la demande pour la tâche de fond', async () => {
    await expect(requestGeneration(db, people.contributor, workspaceId, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await requestGeneration(db, people.editor, workspaceId, NOW);
    expect((await generationStatus(db, people.editor, workspaceId, NOW)).requestedAt).toEqual(NOW);
  });

  it('programmation contrôlée ; réservée à l’administration', async () => {
    await expect(configureGeneration(db, people.admin, workspaceId, { auto: true, cron: 'lundi 7h30' }, NOW)).rejects.toMatchObject({ code: 'cron_invalide' });
    await expect(configureGeneration(db, people.editor, workspaceId, { auto: true, cron: '0 8 * * 1' }, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await configureGeneration(db, people.admin, workspaceId, { auto: true, cron: ' 0  8 * * 1 ' }, NOW);
    expect(await generationStatus(db, people.viewer, workspaceId, NOW)).toMatchObject({ autoGeneration: true, cron: '0 8 * * 1' });
  });

  it('rapports résumés ; le coût de l’IA et le modèle ne sortent jamais vers le client', async () => {
    const run = await asSystem(db, async (trx) => {
      const row = await trx
        .insertInto('generation_runs')
        .values({
          workspace_id: workspaceId,
          kind: 'weekly',
          status: 'done',
          started_at: NOW,
          finished_at: NOW,
          weeks: ['2026-11-16', '2026-11-23'],
          model: 'claude-opus-5-5',
          prompt_version: 'v1',
          report: JSON.stringify({ posts: [{ remaining: [] }, { remaining: ['Chiffre absent'] }], unplaced: [{}], errors: [], costUsd: 0.42 }),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('ai_usage')
        .values([
          { workspace_id: workspaceId, run_id: row.id, provider: 'anthropic', model: 'claude-opus-5-5', purpose: 'write', kind: 'text', cost_usd: '0.30', cost_eur: '0.26', counted_in_quota: true, at: NOW },
          { workspace_id: workspaceId, run_id: row.id, provider: 'anthropic', model: 'claude-opus-5-5', purpose: 'verify', kind: 'text', cost_usd: '0.12', cost_eur: '0.10', counted_in_quota: false, at: NOW },
          // Une image comptée au quota n'est pas un post rédigé.
          { workspace_id: workspaceId, run_id: row.id, provider: 'higgsfield', model: 'soul', purpose: 'image', kind: 'image', units: 0, cost_usd: '0.05', cost_eur: '0.04', counted_in_quota: true, at: NOW },
          // Mois précédent : pas compté.
          { workspace_id: workspaceId, provider: 'anthropic', model: 'claude-opus-5-5', purpose: 'write', kind: 'text', cost_usd: '9', cost_eur: '8', counted_in_quota: true, at: new Date('2026-10-30T09:00:00Z') },
        ])
        .execute();
      return row.id;
    });
    const status = await generationStatus(db, people.viewer, workspaceId, NOW);
    expect(status.runs[0]).toMatchObject({ id: run, status: 'done', created: 2, withMarkers: 1, unplaced: 1, errors: 0 });
    expect(status.month).toEqual({ countedPosts: 1 });
    // Espace pilote : même chiffre côté Abonnement, les images à part.
    const allowance = await asSystem(db, (trx) => allowanceForWorkspace(trx, workspaceId, NOW));
    expect(allowance).toMatchObject({ mode: 'pilot', posts: { used: 1, limit: null, remaining: null }, images: { used: 0, limit: null } });
    expect(status.quota).toEqual({ used: 1, limit: null, remaining: null });
    const detail = await getGenerationRun(db, people.viewer, workspaceId, run);
    expect(detail).toMatchObject({ weeks: ['2026-11-16', '2026-11-23'] });
    const visible = JSON.stringify({ status, detail });
    for (const hidden of ['claude-opus', 'costUsd', 'costEur', 'promptVersion', '0.42']) expect(visible).not.toContain(hidden);
    await expect(getGenerationRun(db, people.stranger, workspaceId, run)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('état réel de la rédaction', () => {
  async function workspaceWith(options: { account?: boolean; line?: boolean; trialEnded?: boolean } = {}) {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const user = await createUser(db, 'gestion');
    await addMember(db, ws, user, 'admin');
    if (options.account !== false) await createAccount(db, ws, { display_name: 'Compte' });
    if (options.line !== false) await asSystem(db, (trx) => trx.insertInto('editorial_lines').values({ workspace_id: ws, version: 1, rules: '{}' }).execute());
    if (options.trialEnded) await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: new Date(NOW.getTime() - 86_400_000) }).where('id', '=', org.orgId).execute());
    return { ws, user };
  }

  it('sans compte, sans ligne ou sans quota : la demande est refusée, avec la prochaine action', async () => {
    const noAccount = await workspaceWith({ account: false });
    await expect(requestGeneration(db, noAccount.user, noAccount.ws, NOW)).rejects.toMatchObject({ code: 'redaction_sans_compte' });
    expect((await generationStatus(db, noAccount.user, noAccount.ws, NOW)).blocker).toMatchObject({ code: 'redaction_sans_compte', href: `/comptes/${noAccount.ws}` });
    const noLine = await workspaceWith({ line: false });
    await expect(requestGeneration(db, noLine.user, noLine.ws, NOW)).rejects.toMatchObject({ code: 'redaction_sans_ligne' });
    const over = await workspaceWith({ trialEnded: true });
    await expect(requestGeneration(db, over.user, over.ws, NOW)).rejects.toMatchObject({ code: 'redaction_quota' });
    expect((await generationStatus(db, over.user, over.ws, NOW)).blocker).toMatchObject({ code: 'redaction_quota', href: `/abonnement/${over.ws}`, message: expect.stringContaining('abonnement') });
    const asked = await asSystem(db, (trx) => trx.selectFrom('workspaces').select('generation_requested_at').where('id', 'in', [noAccount.ws, noLine.ws, over.ws]).execute());
    expect(asked.every((w) => w.generation_requested_at === null)).toBe(true);
  });

  it('dit où en est la rédaction : demandée, en cours, relance, échec, suspension', async () => {
    const { ws, user } = await workspaceWith();
    const phase = async (at = NOW) => (await generationStatus(db, user, ws, at)).phase;
    expect(await phase()).toBe('idle');
    await requestGeneration(db, user, ws, NOW);
    expect(await phase()).toBe('requested');
    const later = new Date(NOW.getTime() + 60_000);
    const run = await asSystem(db, async (trx) => {
      await trx.updateTable('workspaces').set({ generation_requested_at: null }).where('id', '=', ws).execute();
      return trx.insertInto('generation_runs').values({ workspace_id: ws, kind: 'weekly', status: 'running', started_at: later, lease_until: new Date(later.getTime() + 600_000) }).returning('id').executeTakeFirstOrThrow();
    });
    expect(await phase(later)).toBe('running');
    const retryAt = new Date(later.getTime() + 120_000);
    await asSystem(db, async (trx) => {
      await trx.updateTable('generation_runs').set({ status: 'failed', finished_at: later, lease_until: null, error: 'Fournisseur injoignable' }).where('id', '=', run.id).execute();
      await trx.updateTable('workspaces').set({ generation_retry_at: retryAt, generation_failures: 1 }).where('id', '=', ws).execute();
    });
    expect(await generationStatus(db, user, ws, later)).toMatchObject({ phase: 'retrying', retryAt });
    await asSystem(db, (trx) => trx.insertInto('ai_service_hold').values({ reason: 'quota', detail: 'plafond', since: later, until: new Date(later.getTime() + 1_800_000) }).execute());
    expect(await phase(later)).toBe('held');
    await asSystem(db, async (trx) => {
      await trx.deleteFrom('ai_service_hold').execute();
      await trx.updateTable('workspaces').set({ generation_retry_at: null, generation_failures: 0 }).where('id', '=', ws).execute();
    });
    expect(await phase(later)).toBe('failed');
    // « Réessayer » repart de zéro.
    await requestGeneration(db, user, ws, new Date(later.getTime() + 1000));
    expect(await asSystem(db, (trx) => trx.selectFrom('workspaces').select(['generation_retry_at', 'generation_failures']).where('id', '=', ws).executeTakeFirstOrThrow())).toEqual({ generation_retry_at: null, generation_failures: 0 });
    expect(await phase(later)).toBe('requested');
  });
});

describe('transparence (GEN-06, GEN-12)', () => {
  it('le post affiche son origine, avec un lien vers sa source', async () => {
    const cell = await asSystem(db, (trx) =>
      trx.insertInto('planning_cells').values({ workspace_id: workspaceId, row_kind: 'account', account_id: accountId, week_start: '2026-11-16', content: 'Webinaire DUERP' }).returning('id').executeTakeFirstOrThrow(),
    );
    const fromCell = await createPost(db, workspaceId, accountId, { planning_cell_id: cell.id });
    expect((await getPostDetail(db, people.viewer, fromCell, NOW)).origin).toMatchObject({
      label: 'Planning',
      detail: 'Webinaire DUERP',
      href: `/planning/${workspaceId}/case?ligne=${encodeURIComponent(`compte:${accountId}`)}&semaine=2026-11-16`,
      aiWritten: true,
      versionNo: 1,
    });
    const idea = await asSystem(db, (trx) => trx.insertInto('ideas').values({ workspace_id: workspaceId, title: 'Nouvelle salle', origin: 'team' }).returning('id').executeTakeFirstOrThrow());
    const fromIdea = await createPost(db, workspaceId, accountId, { idea_id: idea.id, origin: 'team_idea', scheduled_at: new Date('2026-11-18T11:00:00Z') });
    expect((await getPostDetail(db, people.viewer, fromIdea, NOW)).origin).toMatchObject({ label: 'Idée de l’équipe', detail: 'Nouvelle salle' });
    const byAi = await createPost(db, workspaceId, accountId, { origin: 'ai_idea', source_note: 'La prévention des TMS', scheduled_at: new Date('2026-11-19T11:00:00Z') });
    expect((await getPostDetail(db, people.viewer, byAi, NOW)).origin).toMatchObject({ label: 'Idée de l’IA', detail: 'La prévention des TMS', href: null });
  });

  it('toute personne qui voit le post peut le signaler ; jamais celui d’un autre client', async () => {
    const postId = await createPost(db, workspaceId, accountId, { scheduled_at: new Date('2026-11-20T11:00:00Z') });
    const receipt = await reportContent(db, people.viewer, postId, ' Chiffre faux dans la 2e phrase ', NOW);
    expect(receipt).toMatchObject({ accountName: 'JP', reporterEmail: expect.stringContaining('viewer.') });
    const stored = await asSystem(db, (trx) => trx.selectFrom('content_reports').select(['reason', 'status']).where('id', '=', receipt.reportId).executeTakeFirstOrThrow());
    expect(stored).toEqual({ reason: 'Chiffre faux dans la 2e phrase', status: 'open' });
    await expect(reportContent(db, people.viewer, postId, '  ', NOW)).rejects.toMatchObject({ code: 'motif_signalement_requis' });
    await expect(reportContent(db, people.stranger, postId, 'x', NOW)).rejects.toBeInstanceOf(NotFoundError);
  });
});

import { FakeModel, type TextModel } from '@posts-auto/ai';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '../errors.ts';
import { requestVisualRedo } from '../visuals/visual-requests.ts';
import { assistPost, pendingHooks, proposeHooks, applyHook } from './assist.ts';

let db: Database;
let workspaceId: string;
let accountId: string;
let holder: string;
let contributor: string;
const NOW = new Date('2026-11-16T09:00:00Z');
const BODY = 'Première accroche d’origine.\n\nDeuxième paragraphe, qui donne les faits.\n\nEt vous ?';
let slot = 0;
const newPost = (values: Parameters<typeof createPost>[3] = {}) => createPost(db, workspaceId, accountId, { body: BODY, scheduled_at: new Date(Date.UTC(2026, 10, 17 + (slot += 1), 11)), ...values });
const versions = (postId: string) =>
  asSystem(db, (trx) => trx.selectFrom('post_versions').select(['revision', 'body', 'author_kind', 'author_user_id']).where('post_id', '=', postId).orderBy('revision').execute());

beforeAll(async () => {
  db = await openTestDatabase();
  workspaceId = (await createOrganization(db)).workspaceIds[0] as string;
  holder = await createUser(db, 'titulaire');
  contributor = await createUser(db, 'contributrice');
  await addMember(db, workspaceId, holder, 'contributor');
  await addMember(db, workspaceId, contributor, 'contributor');
  accountId = await createAccount(db, workspaceId, { display_name: 'JP', holder_user_id: holder });
});
afterAll(() => closeTestDatabase(db));

const short = `Accroche raccourcie.\n\n${'Le texte utile, plus court. '.repeat(25)}\n\nVotre avis ?`;
/** Modèle qui propose ces accroches ; la relecture les accepte, sauf celles citées. */
const hooksModel = (hooks: readonly string[], rejected: readonly string[] = []) =>
  new FakeModel((call) => {
    if (call.purpose !== 'verify') return { hooks };
    const bad = rejected.find((hook) => call.task.includes(`<document type="texte_a_relire" id="texte">\n${hook}`));
    return { issues: bad === undefined ? [] : [{ kind: 'fait_non_source', excerpt: bad, explanation: 'Chiffre absent des sources', blocking: true }] };
  });

describe('retouches à la demande (GEN-08)', () => {
  it('« Raccourcir » : nouvelle révision vérifiée, écrite par l’IA à la demande du titulaire, hors quota', async () => {
    const postId = await newPost();
    const model = new FakeModel((call) => (call.purpose === 'verify' ? { issues: [] } : { body: short, summary: 's', sourcesUsed: [], missingInformation: [], ignoredInstructions: [] }));
    expect(await assistPost(db, model, holder, postId, 'raccourcir', NOW)).toEqual({ remaining: [] });
    expect(model.calls[0]?.task).toContain('Raccourcis le texte');
    expect(model.calls[0]?.task).toContain('Première accroche d’origine.');
    expect(model.calls[0]?.context).toContain('Compte : JP');
    expect((await versions(postId)).map((v) => [v.revision, v.author_kind, v.author_user_id])).toEqual([
      [1, 'ai', null],
      [2, 'ai', holder],
    ]);
    const usage = await asSystem(db, (trx) => trx.selectFrom('ai_usage').select(['purpose', 'counted_in_quota']).where('post_id', '=', postId).execute());
    expect(usage.every((u) => !u.counted_in_quota)).toBe(true);
    const history = await asSystem(db, (trx) => trx.selectFrom('post_status_history').select('reason').where('post_id', '=', postId).execute());
    expect(history.map((h) => h.reason)).toContain('Retouche demandée à l’IA : Raccourcis le texte d’environ un tiers, sans perdre l’information utile ni le lien éventuel.');
  });

  it('un problème restant après vérification est signalé par un marqueur et rendu à la page', async () => {
    const postId = await newPost();
    const issue = { kind: 'fait_non_source', excerpt: '87 %', explanation: 'Chiffre absent', blocking: true };
    const model = new FakeModel((call) => (call.purpose === 'verify' ? { issues: [issue] } : { body: short, summary: 's', sourcesUsed: [], missingInformation: [], ignoredInstructions: [] }));
    const result = await assistPost(db, model, holder, postId, 'ton_direct', NOW);
    expect(result.remaining).toHaveLength(1);
    expect((await versions(postId)).at(-1)?.body.startsWith('[À VÉRIFIER')).toBe(true);
  });

  it('réservé à qui peut corriger le post, sur un post à valider', async () => {
    const postId = await newPost();
    await expect(assistPost(db, new FakeModel(), contributor, postId, 'raccourcir', NOW)).rejects.toBeInstanceOf(ForbiddenError);
    const validated = await newPost({ status: 'valide' });
    await expect(assistPost(db, new FakeModel(), holder, validated, 'raccourcir', NOW)).rejects.toMatchObject({ code: 'not_editable' });
    await expect(assistPost(db, new FakeModel(), holder, postId, 'traduire' as 'raccourcir', NOW)).rejects.toMatchObject({ code: 'retouche_inconnue' });
  });

  it('« Proposer 3 accroches » : propositions gardées une heure, l’accroche choisie remplace le premier paragraphe', async () => {
    const postId = await newPost();
    const model = hooksModel(['Accroche A', 'Accroche B #hashtag', 'Accroche C', 'Accroche D']);
    expect(await proposeHooks(db, model, holder, postId, NOW)).toEqual(['Accroche A', 'Accroche B', 'Accroche C']);
    expect(await pendingHooks(db, holder, postId, new Date(NOW.getTime() + 30 * 60_000))).toEqual(['Accroche A', 'Accroche B', 'Accroche C']);
    expect(await pendingHooks(db, holder, postId, new Date(NOW.getTime() + 61 * 60_000))).toEqual([]);
    // Une autre personne ne voit pas les propositions faites au titulaire.
    expect(await pendingHooks(db, contributor, postId, NOW)).toEqual([]);

    await applyHook(db, holder, postId, 1, NOW);
    expect((await versions(postId)).at(-1)).toMatchObject({ revision: 2, author_kind: 'user', body: 'Accroche B\n\nDeuxième paragraphe, qui donne les faits.\n\nEt vous ?' });
    // Le texte a changé : les propositions ne s'appliquent plus.
    expect(await pendingHooks(db, holder, postId, NOW)).toEqual([]);
    await expect(applyHook(db, holder, postId, 0, NOW)).rejects.toMatchObject({ code: 'accroche_expiree' });
  });

  it('une accroche ne peut pas effacer un marqueur bloquant (VAL-03)', async () => {
    const body = '[À VÉRIFIER : 87 %] Une accroche à vérifier.\n\nDeuxième paragraphe.';
    const postId = await newPost({ body });
    await proposeHooks(db, hooksModel(['Accroche sans marqueur']), holder, postId, NOW);
    await expect(applyHook(db, holder, postId, 0, NOW)).rejects.toMatchObject({ code: 'blocking_markers' });
    expect((await versions(postId)).at(-1)?.body).toBe(body);
  });

  it('une retouche qui efface un marqueur est rejetée : il ne disparaît que par une action humaine', async () => {
    const body = `Webinaire gratuit le [À COMPLÉTER : date].\n\n${'Un texte utile pour le lecteur. '.repeat(10)}`;
    const postId = await newPost({ body });
    const erased = body.replace('[À COMPLÉTER : date]', '12 janvier');
    const model = new FakeModel((call) => (call.purpose === 'verify' ? { issues: [] } : { body: erased, summary: 's', sourcesUsed: [], missingInformation: [], ignoredInstructions: [] }));
    await expect(assistPost(db, model, holder, postId, 'raccourcir', NOW)).rejects.toMatchObject({ code: 'retouche_marqueur' });
    expect((await versions(postId)).at(-1)?.body).toBe(body);
  });

  it('une retouche qui garde le marqueur passe', async () => {
    const postId = await newPost({ body: `Webinaire le [À COMPLÉTER : date].\n\n${'Un texte utile pour le lecteur. '.repeat(10)}` });
    const kept = `Webinaire le [À COMPLÉTER : date].\n\n${'Un texte plus direct pour le lecteur. '.repeat(20)}`;
    const model = new FakeModel((call) => (call.purpose === 'verify' ? { issues: [] } : { body: kept, summary: 's', sourcesUsed: [], missingInformation: [], ignoredInstructions: [] }));
    await expect(assistPost(db, model, holder, postId, 'ton_direct', NOW)).resolves.toEqual({ remaining: [] });
    expect((await versions(postId)).at(-1)?.body).toBe(kept);
  });

  it('une accroche passe les contrôles de toute rédaction : règles et relecture', async () => {
    const postId = await newPost();
    const invented = '93 % des PME ont été sanctionnées en 2025, selon l’INRS';
    const hooks = await proposeHooks(db, hooksModel(['Une accroche honnête', 'Contactez-nous @Secutop dès demain', invented], [invented]), holder, postId, NOW);
    expect(hooks).toEqual(['Une accroche honnête']);
  });

  it('aucune accroche valable : la personne le sait, rien n’est proposé', async () => {
    const postId = await newPost();
    await expect(proposeHooks(db, hooksModel(['Contactez-nous @Secutop']), holder, postId, NOW)).rejects.toMatchObject({ code: 'accroches_refusees' });
    expect(await pendingHooks(db, holder, postId, NOW)).toEqual([]);
  });

  it('une accroche qui ferait dépasser la limite de LinkedIn donne un message clair', async () => {
    const rest = 'Texte utile. '.repeat(229);
    const postId = await newPost({ body: `Court.\n\n${rest}` });
    const room = 3000 - [...`\n\n${rest}`].length;
    const longHook = 'Accroche longue '.repeat(5).slice(0, room + 5);
    await asSystem(db, (trx) =>
      trx
        .insertInto('generation_runs')
        .values({ workspace_id: workspaceId, kind: 'on_demand', status: 'done', started_at: NOW, finished_at: NOW, triggered_by: holder, report: JSON.stringify({ postId, kind: 'accroches', hooks: [longHook], revision: 1 }) })
        .execute(),
    );
    await expect(applyHook(db, holder, postId, 0, NOW)).rejects.toMatchObject({ code: 'body_too_long' });
  });
});

describe('droit d’utiliser l’IA (A5-09)', () => {
  it('après l’essai, ni retouche ni accroche ni visuel : aucun appel à l’IA', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const user = await createUser(db, 'fin-essai');
    await addMember(db, ws, user, 'admin');
    const account = await createAccount(db, ws, { display_name: 'Essai', holder_user_id: user });
    const postId = await createPost(db, ws, account, { body: BODY, scheduled_at: new Date('2026-11-30T11:00:00Z') });
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: new Date(NOW.getTime() - 86_400_000) }).where('id', '=', org.orgId).execute());
    const model = new FakeModel();
    await expect(assistPost(db, model, user, postId, 'raccourcir', NOW)).rejects.toMatchObject({ code: 'ia_non_incluse' });
    await expect(proposeHooks(db, model, user, postId, NOW)).rejects.toMatchObject({ code: 'ia_non_incluse' });
    await expect(requestVisualRedo(db, user, postId, { photoMode: 'keep' }, NOW)).rejects.toMatchObject({ code: 'ia_non_incluse' });
    expect(model.calls).toHaveLength(0);
  });
});

describe('double clic sur une retouche (A3-10)', () => {
  it('le second envoi est refusé sans appel à l’IA ni retouche comptée', async () => {
    const postId = await newPost();
    const inner = new FakeModel((call) => (call.purpose === 'verify' ? { issues: [] } : { body: short, summary: 's', sourcesUsed: [], missingInformation: [], ignoredInstructions: [] }));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: TextModel = {
      provider: inner.provider,
      model: inner.model,
      call: async (request) => {
        await gate;
        return inner.call(request);
      },
    };
    const first = assistPost(db, slow, holder, postId, 'raccourcir', NOW);
    await vi.waitFor(async () => {
      const lock = await asSystem(db, (trx) => trx.selectFrom('action_guards').select('key').where('key', '=', `verrou:retouche:${postId}`).executeTakeFirst());
      expect(lock).toBeDefined();
    });
    await expect(assistPost(db, slow, holder, postId, 'ton_direct', NOW)).rejects.toMatchObject({ code: 'ia_en_cours' });
    await expect(proposeHooks(db, slow, holder, postId, NOW)).rejects.toMatchObject({ code: 'ia_en_cours' });
    release();
    await expect(first).resolves.toEqual({ remaining: [] });
    expect(await versions(postId)).toHaveLength(2);
    const counted = await asSystem(db, (trx) => trx.selectFrom('audit_log').select('id').where('action', '=', 'post.retouche_ia').where('entity_id', '=', postId).execute());
    expect(counted).toHaveLength(1);
    // Le verrou est rendu : une retouche suivante repart normalement.
    await expect(assistPost(db, inner, holder, postId, 'ton_direct', NOW)).resolves.toEqual({ remaining: [] });
  });
});

describe('coût des retouches', () => {
  it('au plus 30 retouches par personne et par heure', async () => {
    const postId = await newPost();
    const model = hooksModel(['Accroche une', 'Accroche deux', 'Accroche trois']);
    // Les demandes déjà faites dans ce fichier comptent aussi : on complète jusqu'à la limite.
    let refused: unknown = null;
    for (let i = 0; i < 40 && refused === null; i += 1) {
      refused = await proposeHooks(db, model, holder, postId, NOW).then(
        () => null,
        (error: unknown) => error,
      );
    }
    expect(refused).toMatchObject({ code: 'trop_de_retouches' });
    await expect(proposeHooks(db, model, holder, postId, new Date(NOW.getTime() + 3_601_000))).resolves.toHaveLength(3);
  });
});

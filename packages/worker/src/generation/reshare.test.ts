/**
 * M10 : un post publié par la page, proposé en relais aux profils de l'espace, rédigé dans la voix
 * de chacun, validé, refusé ou repris par son titulaire.
 */
import { FakeModel } from '@posts-auto/ai';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { ForbiddenError, RefusedError, proposePageReshare, reshareOptions } from '@posts-auto/services';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runRequestTick } from './requests.ts';
import { runReworkTick } from './reworks.ts';

let db: Database;
let workspaceId: string;
let editor: string;
let jpHolder: string;
let jp: string;
let claire: string;
let page: string;
// Lundi 16 novembre 2026, 10h00 à Paris.
const NOW = new Date('2026-11-16T09:00:00Z');

beforeAll(async () => {
  db = await openTestDatabase();
  workspaceId = (await createOrganization(db)).workspaceIds[0] as string;
  editor = await createUser(db, 'editrice');
  jpHolder = await createUser(db, 'jp');
  const claireHolder = await createUser(db, 'claire');
  await addMember(db, workspaceId, editor, 'editor');
  await addMember(db, workspaceId, jpHolder, 'contributor');
  await addMember(db, workspaceId, claireHolder, 'contributor');
  jp = await createAccount(db, workspaceId, { display_name: 'Jean-Pierre', holder_user_id: jpHolder });
  claire = await createAccount(db, workspaceId, { display_name: 'Claire', holder_user_id: claireHolder });
  // Ni titulaire pour valider, ni connexion : ces profils ne sont pas sollicités.
  await createAccount(db, workspaceId, { display_name: 'Sans titulaire' });
  await createAccount(db, workspaceId, { display_name: 'Révoqué', holder_user_id: claireHolder, status: 'revoked' });
  page = await createAccount(db, workspaceId, { display_name: 'Secutop', kind: 'page' });
});
afterAll(() => closeTestDatabase(db));

let pagePosts = 0;
/** Un post publié par la page, chacun sur son propre créneau passé. */
function pagePost(values: Parameters<typeof createPost>[3] = {}) {
  pagePosts += 1;
  const at = new Date(Date.UTC(2026, 10, 13 - pagePosts, 11));
  return createPost(db, workspaceId, page, { status: 'publie', scheduled_at: at, published_at: at, external_post_urn: 'urn:li:share:7000', body: 'Secutop ouvre une salle de formation à Lyon.', ...values });
}

describe('relais des posts de la page (M10)', () => {
  it('proposé une fois, aux profils connectés avec un titulaire ; un commentaire court par profil, sans visuel', async () => {
    const parent = await pagePost();
    const options = await reshareOptions(db, editor, workspaceId, parent);
    expect(options).toMatchObject({ possible: true, alreadyProposedTo: null });
    expect(options.profiles.map((p) => p.name)).toEqual(['Claire', 'Jean-Pierre']);

    const { requestId, profiles } = await proposePageReshare(db, editor, workspaceId, parent, NOW);
    expect(profiles).toBe(2);
    await expect(proposePageReshare(db, editor, workspaceId, parent, NOW)).rejects.toMatchObject({ code: 'relais_deja_propose' });
    expect(await reshareOptions(db, editor, workspaceId, parent)).toMatchObject({ possible: false, alreadyProposedTo: 2 });

    const model = new FakeModel();
    const report = await runRequestTick({ db, model, clock: () => NOW });
    expect(report.done).toEqual([requestId]);
    const posts = await asSystem(db, (trx) => trx.selectFrom('posts').select(['id', 'account_id', 'status', 'reshare_of_post_id']).where('request_id', '=', requestId).orderBy('account_id').execute());
    expect(posts.map((p) => p.account_id).sort()).toEqual([jp, claire].sort());
    expect(posts.every((p) => p.status === 'a_valider' && p.reshare_of_post_id === parent)).toBe(true);
    const media = await asSystem(db, (trx) => trx.selectFrom('post_media').select('post_id').where('post_id', 'in', posts.map((p) => p.id)).execute());
    expect(media).toHaveLength(0);
    const write = model.calls.find((c) => c.purpose === 'write');
    expect(write?.task).toContain('C’est un relais');
    expect(write?.task).toContain('Secutop ouvre une salle de formation à Lyon.');
    expect(write?.context).toMatch(/longueur entre 80 et 700 caractères/);
  });

  it('refusé par le titulaire : abandonné, sans autre sujet ; à modifier : repris comme relais', async () => {
    const parent = await pagePost({ external_post_urn: 'urn:li:share:7001' });
    const { requestId } = await proposePageReshare(db, editor, workspaceId, parent, NOW);
    await runRequestTick({ db, model: new FakeModel(), clock: () => NOW });
    const [first, second] = await asSystem(db, (trx) => trx.selectFrom('posts').select(['id', 'account_id']).where('request_id', '=', requestId).orderBy('account_id').execute());
    await asSystem(db, async (trx) => {
      await trx.updateTable('posts').set({ status: 'refuse', decision_note: 'pas_le_moment' }).where('id', '=', first?.id as string).execute();
      await trx.updateTable('posts').set({ status: 'modif', decision_note: 'Parle de mon équipe' }).where('id', '=', second?.id as string).execute();
      // Le texte de démonstration porte un marqueur à compléter : le titulaire l'a complété.
      const { current_version_id: version } = await trx.selectFrom('posts').select('current_version_id').where('id', '=', second?.id as string).executeTakeFirstOrThrow();
      await trx.updateTable('post_versions').set({ body: 'Je relaie ce post : notre salle de Lyon accueille ses premiers stagiaires.' }).where('id', '=', version as string).execute();
    });
    const model = new FakeModel();
    const report = await runReworkTick({ db, model, clock: () => NOW });
    expect(report.abandoned).toContain(first?.id);
    expect(report.reworked).toContain(second?.id);
    const refused = await asSystem(db, (trx) => trx.selectFrom('posts').select('status').where('id', '=', first?.id as string).executeTakeFirstOrThrow());
    expect(refused.status).toBe('abandonne');
    const next = await asSystem(db, (trx) => trx.selectFrom('posts').select(['status', 'reshare_of_post_id']).where('replaces_post_id', '=', second?.id as string).executeTakeFirstOrThrow());
    expect(next).toEqual({ status: 'a_valider', reshare_of_post_id: parent });
    expect(model.calls.find((c) => c.purpose === 'rework')?.task).toContain('C’est un relais');
  });

  it('réservé à la gestion du contenu, aux posts de la page publiés par Rostra', async () => {
    const parent = await pagePost({ external_post_urn: 'urn:li:share:7002' });
    await expect(proposePageReshare(db, jpHolder, workspaceId, parent, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    const profilePost = await createPost(db, workspaceId, jp, { status: 'publie', scheduled_at: new Date('2026-11-12T11:00:00Z'), published_at: NOW, external_post_urn: 'urn:li:share:7003' });
    await expect(proposePageReshare(db, editor, workspaceId, profilePost, NOW)).rejects.toMatchObject({ code: 'relais_page' });
    const manual = await pagePost({ external_post_urn: null, published_manually: true });
    await expect(proposePageReshare(db, editor, workspaceId, manual, NOW)).rejects.toBeInstanceOf(RefusedError);
    const pending = await createPost(db, workspaceId, page, { status: 'valide', scheduled_at: new Date('2026-11-20T11:00:00Z') });
    await expect(proposePageReshare(db, editor, workspaceId, pending, NOW)).rejects.toMatchObject({ code: 'relais_non_publie' });
    expect(await reshareOptions(db, jpHolder, workspaceId, parent)).toMatchObject({ possible: false });
  });
});

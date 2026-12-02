/**
 * Z1-01 : « Publier sans me demander » ne prend qu'un post produit par la rédaction et jamais
 * touché depuis. Chaque geste passe par le vrai service ; la condition est unique et refuse par
 * défaut, y compris pour une écriture qui viendrait d'une autre voie.
 */
import { FakeModel } from '@posts-auto/ai';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import {
  addPostPhotos,
  applyHook,
  assistPost,
  editPostText,
  ensureGalleryTemplates,
  makeCarousel,
  movePostPhoto,
  proposeHooks,
  removePostPhoto,
  requestVisualRedo,
  setFirstComment,
} from '@posts-auto/services';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runWeeklyGeneration } from '../generation/weekly.ts';
import { MemoryMediaStore } from '../media/media-store.ts';
import { runVisualTick } from '../visuals/visual-job.ts';
import { runAutoValidationTick } from './auto-validate.ts';

const NOW = new Date('2026-11-23T08:00:00Z');
const gif = (label: string) => ({ bytes: new Uint8Array(Buffer.from(`GIF89a${label}`)), altText: label });
const BODY = 'Première accroche d’origine.\n\nDeuxième paragraphe, qui donne les faits.\n\nEt vous ?';
const REWRITTEN = `Accroche raccourcie.\n\n${'Le texte utile, plus court. '.repeat(25)}\n\nVotre avis ?`;

let db: Database;
let workspaceId: string;
let holder: string;
let accountId: string;
const media = new MemoryMediaStore();
let slot = 0;

beforeAll(async () => {
  db = await openTestDatabase();
  workspaceId = (await createOrganization(db)).workspaceIds[0] as string;
  holder = await createUser(db, 'titulaire');
  await addMember(db, workspaceId, holder, 'contributor');
  accountId = await createAccount(db, workspaceId, { holder_user_id: holder, status: 'connected', publish_mode: 'auto' });
  await asSystem(db, async (trx) => {
    await ensureGalleryTemplates(trx, workspaceId);
    await trx.insertInto('account_consents').values({ workspace_id: workspaceId, account_id: accountId, user_id: holder, kind: 'auto_validate', text_version: 'test', granted_at: NOW }).execute();
  });
});
afterAll(() => closeTestDatabase(db));
beforeEach(() => asSystem(db, (trx) => trx.deleteFrom('visual_tasks').execute()));

const nextSlot = () => {
  slot += 1;
  return new Date(Date.UTC(2026, 10, 24 + Math.floor(slot / 6), 8 + (slot % 6) * 2));
};

/** Un post tel que la rédaction le dépose : texte, puis visuels, puis la marque, en dernier. */
async function written(visuals = 1): Promise<{ id: string; assets: string[] }> {
  const id = await createPost(db, workspaceId, accountId, { body: BODY, scheduled_at: nextSlot() });
  const assets: string[] = [];
  for (let position = 1; position <= visuals; position += 1) {
    const key = `${workspaceId}/visuels/${id}-${position}.png`;
    await media.write(key, new Uint8Array([137, 80, 78, 71]));
    assets.push(
      await asSystem(db, async (trx) => {
        const asset = await trx
          .insertInto('media_assets')
          .values({ workspace_id: workspaceId, kind: 'rendered', storage_key: key, mime: 'image/png', render_content: JSON.stringify({ title: 'Le chiffre est 7', subtitle: null, bullets: ['Un', 'Deux'], signature: 'S', issues: [], notes: [], photo: null }) })
          .returning('id')
          .executeTakeFirstOrThrow();
        const { current_version_id: version } = await trx.selectFrom('posts').select('current_version_id').where('id', '=', id).executeTakeFirstOrThrow();
        await trx.insertInto('post_media').values({ workspace_id: workspaceId, post_id: id, asset_id: asset.id, position, visual_text_version_id: version }).execute();
        return asset.id;
      }),
    );
  }
  await asSystem(db, (trx) => trx.updateTable('posts').set({ content_pristine: true }).where('id', '=', id).execute());
  return { id, assets };
}

const statusOf = async (id: string) => (await asSystem(db, (trx) => trx.selectFrom('posts').select('status').where('id', '=', id).executeTakeFirstOrThrow())).status;
const assistModel = () => new FakeModel((call) => (call.purpose === 'verify' ? { issues: [] } : { body: REWRITTEN, summary: 's', sourcesUsed: [], missingInformation: [], ignoredInstructions: [] }));
const hooksModel = () => new FakeModel((call) => (call.purpose === 'verify' ? { issues: [] } : { hooks: ['Une nouvelle accroche.'] }));

type Written = Awaited<ReturnType<typeof written>>;
const GESTURES: readonly (readonly [string, (post: Written) => Promise<unknown>, number?])[] = [
  ['texte corrigé', (post) => editPostText(db, holder, post.id, 'Texte corrigé par le titulaire.', NOW)],
  ['retouche demandée à l’IA', (post) => assistPost(db, assistModel(), holder, post.id, 'raccourcir', NOW)],
  [
    'accroche choisie',
    async (post) => {
      await proposeHooks(db, hooksModel(), holder, post.id, NOW);
      await applyHook(db, holder, post.id, 0, NOW);
    },
  ],
  ['premier commentaire ajouté', (post) => setFirstComment(db, holder, post.id, 'Le lien du guide', NOW)],
  ['photo ajoutée', (post) => addPostPhotos(db, media, holder, post.id, [gif('A')], NOW)],
  ['photo retirée', (post) => removePostPhoto(db, holder, post.id, post.assets[0] as string, NOW)],
  ['photos réordonnées', (post) => movePostPhoto(db, holder, post.id, post.assets[1] as string, 'up', NOW), 2],
  ['visuel demandé, en préparation', (post) => requestVisualRedo(db, holder, post.id, { instruction: 'Le chiffre est faux : mettre 70', photoMode: 'none' }, NOW)],
  [
    'visuel refait et prêt',
    async (post) => {
      await requestVisualRedo(db, holder, post.id, { instruction: 'Le chiffre est faux : mettre 70', photoMode: 'none' }, NOW);
      expect((await runVisualTick({ db, model: new FakeModel(), media, clock: () => NOW })).done).toContain(post.id);
    },
  ],
  ['visuel transformé en carrousel', (post) => makeCarousel(db, media, holder, post.id, NOW)],
  [
    'carrousel dont la composition échoue',
    (post) => makeCarousel(db, { read: (key) => media.read(key), write: () => Promise.reject(new Error('Disque plein')) }, holder, post.id, NOW).catch(() => undefined),
  ],
  // Une écriture venue d'ailleurs que les services : la base retire la marque quand même.
  [
    'média ajouté sans passer par le service',
    (post) =>
      asSystem(db, async (trx) => {
        const asset = await trx
          .insertInto('media_assets')
          .values({ workspace_id: workspaceId, kind: 'upload', storage_key: `${workspaceId}/x-${post.id}.png`, mime: 'image/png' })
          .returning('id')
          .executeTakeFirstOrThrow();
        await trx.insertInto('post_media').values({ workspace_id: workspaceId, post_id: post.id, asset_id: asset.id, position: 2 }).execute();
      }),
  ],
  ['texte alternatif changé sans passer par le service', (post) => asSystem(db, (trx) => trx.updateTable('post_media').set({ alt_text: 'Autre' }).where('post_id', '=', post.id).execute())],
  ['commentaire écrit sans passer par le service', (post) => asSystem(db, (trx) => trx.updateTable('posts').set({ first_comment: 'Ajouté' }).where('id', '=', post.id).execute())],
  [
    'nouvelle version écrite sans passer par le service',
    (post) => asSystem(db, (trx) => trx.insertInto('post_versions').values({ workspace_id: workspaceId, post_id: post.id, revision: 2, body: 'Autre texte', author_kind: 'ai' }).execute()),
  ],
];

describe('seul un post intact de la rédaction part sans personne (Z1-01)', () => {
  it('témoin : un post de la rédaction, avec son visuel et jamais touché, est validé', async () => {
    const post = await written();
    expect((await runAutoValidationTick({ db, clock: () => NOW })).validated).toContain(post.id);
    expect(await statusOf(post.id)).toBe('valide');
  });

  it.each(GESTURES.map(([label, gesture, visuals]) => ({ label, gesture, visuals })))('$label : le post attend une personne', async ({ gesture, visuals }) => {
    const post = await written(visuals ?? 1);
    await gesture(post);
    expect((await runAutoValidationTick({ db, clock: () => NOW })).validated).not.toContain(post.id);
    expect(await statusOf(post.id)).toBe('a_valider');
    // Le passage suivant, une fois la demande réglée, ne le reprend pas non plus.
    await asSystem(db, (trx) => trx.deleteFrom('visual_tasks').where('post_id', '=', post.id).execute());
    expect((await runAutoValidationTick({ db, clock: () => NOW })).validated).not.toContain(post.id);
  });

  it('refus par défaut : un post sans la marque de la rédaction n’est jamais validé', async () => {
    const id = await createPost(db, workspaceId, accountId, { body: BODY, scheduled_at: nextSlot() });
    expect((await runAutoValidationTick({ db, clock: () => NOW })).validated).not.toContain(id);
    expect(await statusOf(id)).toBe('a_valider');
  });

  it('la marque seule ne suffit pas : un média qui n’est pas le visuel de ce texte reste refusé', async () => {
    const post = await written();
    await asSystem(db, async (trx) => {
      await trx.updateTable('post_media').set({ visual_text_version_id: null }).where('post_id', '=', post.id).execute();
      await trx.updateTable('posts').set({ content_pristine: true }).where('id', '=', post.id).execute();
    });
    expect((await runAutoValidationTick({ db, clock: () => NOW })).validated).not.toContain(post.id);
  });

  it('une vraie rédaction porte la marque et part seule ; retouchée, elle attend', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const person = await createUser(db, 'titulaire-redaction');
    await addMember(db, ws, person, 'contributor');
    const account = await createAccount(db, ws, { display_name: 'Compte', holder_user_id: person, status: 'connected', publish_mode: 'auto' });
    await asSystem(db, async (trx) => {
      await trx.insertInto('account_profiles').values({ account_id: account, workspace_id: ws, posts_per_week: 2, usual_slots: JSON.stringify([{ weekday: 2, time: '12:00' }, { weekday: 4, time: '09:00' }]) }).execute();
      await trx.insertInto('account_consents').values({ workspace_id: ws, account_id: account, user_id: person, kind: 'auto_validate', text_version: 'test', granted_at: NOW }).execute();
    });
    const run = new Date('2026-11-16T06:30:00Z');
    expect((await runWeeklyGeneration({ db, model: new FakeModel(), clock: () => run }, ws)).created).toBeGreaterThan(1);
    const created = await asSystem(db, (trx) => trx.selectFrom('posts').select(['id', 'content_pristine']).where('workspace_id', '=', ws).orderBy('scheduled_at').execute());
    expect(created.every((row) => row.content_pristine)).toBe(true);

    const [touched, untouched] = created;
    await setFirstComment(db, person, touched?.id as string, 'Un complément', run);
    const { validated } = await runAutoValidationTick({ db, clock: () => run });
    expect(validated).toContain(untouched?.id);
    expect(validated).not.toContain(touched?.id);
    expect(await statusOf(touched?.id as string)).toBe('a_valider');
  });
});

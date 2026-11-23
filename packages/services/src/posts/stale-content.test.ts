/**
 * V3-01 : un onglet resté ouvert ne remplace jamais une version plus récente. Toute écriture du
 * texte, des photos ou du commentaire porte l'empreinte de ce que la personne a sous les yeux.
 */
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { FakeModel } from '@posts-auto/ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requestVisualRedo } from '../visuals/visual-requests.ts';
import { assistPost } from './assist.ts';
import { decidePost, editPostText, retryPublicationOutcome } from './post-actions.ts';
import { addPostPhotos, movePostPhoto, removePostPhoto } from './post-media.ts';
import { getPostDetail, setFirstComment } from './post-queries.ts';

let db: Database;
let workspaceId: string;
let accountId: string;
let holder: string;
let delegate: string;

const NOW = new Date('2026-11-16T09:00:00Z');
const PNG = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'));
const noMedia = { write: async () => {} };
const CHANGED = { code: 'contenu_change' };

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  workspaceId = org.workspaceIds[0] as string;
  holder = await createUser(db, 'titulaire');
  delegate = await createUser(db, 'deleguee');
  await addMember(db, workspaceId, holder, 'contributor');
  await addMember(db, workspaceId, delegate, 'editor');
  accountId = await createAccount(db, workspaceId, { holder_user_id: holder });
  await asSystem(db, (trx) => trx.insertInto('account_delegates').values({ account_id: accountId, workspace_id: workspaceId, user_id: delegate }).execute());
});
afterAll(() => closeTestDatabase(db));

let slot = 0;
function newPost(values: Parameters<typeof createPost>[3] = {}) {
  slot += 1;
  return createPost(db, workspaceId, accountId, { scheduled_at: new Date(Date.UTC(2026, 11, 1 + slot, 11)), ...values });
}
const stampOf = async (postId: string) => (await getPostDetail(db, holder, postId, NOW)).contentStamp;
const bodyOf = async (postId: string) => (await getPostDetail(db, holder, postId, NOW)).body;

describe('un onglet périmé ne remplace rien (V3-01)', () => {
  it('reproduction : la déléguée corrige et valide, l’onglet du titulaire est refusé, le post garde sa version', async () => {
    const postId = await newPost({ body: 'Le chiffre est 12.' });
    const staleTab = await stampOf(postId);
    await editPostText(db, delegate, postId, 'Le chiffre exact est 42.', NOW, { contentStamp: staleTab });
    await decidePost(db, delegate, postId, { type: 'validate', contentStamp: await stampOf(postId) }, NOW);

    await expect(editPostText(db, holder, postId, 'Le chiffre est 12, corrigé.', NOW, { contentStamp: staleTab })).rejects.toMatchObject(CHANGED);

    const after = await getPostDetail(db, holder, postId, NOW);
    expect(after.body).toBe('Le chiffre exact est 42.');
    expect(after.status).toBe('valide');
    expect(after.versions).toHaveLength(2);
  });

  it('après avoir vu la version à jour, la personne peut choisir de la remplacer', async () => {
    const postId = await newPost({ body: 'Version 1' });
    const staleTab = await stampOf(postId);
    await editPostText(db, delegate, postId, 'Version 2', NOW);
    await expect(editPostText(db, holder, postId, 'Ma version', NOW, { contentStamp: staleTab })).rejects.toMatchObject(CHANGED);
    await editPostText(db, holder, postId, 'Ma version', NOW, { contentStamp: await stampOf(postId) });
    expect(await bodyOf(postId)).toBe('Ma version');
  });

  it('variantes : photos, ordre, retrait, commentaire, visuel et demande de modification sont refusés', async () => {
    const postId = await newPost();
    await addPostPhotos(db, noMedia, holder, postId, [{ bytes: PNG, mime: 'image/png' }, { bytes: PNG, mime: 'image/png' }], NOW);
    const staleTab = await stampOf(postId);
    const [first] = (await getPostDetail(db, holder, postId, NOW)).media;
    await editPostText(db, delegate, postId, 'Texte plus récent', NOW);
    const shown = { contentStamp: staleTab };

    await expect(addPostPhotos(db, noMedia, holder, postId, [{ bytes: PNG, mime: 'image/png' }], NOW, shown)).rejects.toMatchObject(CHANGED);
    await expect(removePostPhoto(db, holder, postId, first?.assetId as string, NOW, shown)).rejects.toMatchObject(CHANGED);
    await expect(movePostPhoto(db, holder, postId, first?.assetId as string, 'down', NOW, shown)).rejects.toMatchObject(CHANGED);
    await expect(setFirstComment(db, holder, postId, 'Un commentaire', NOW, shown)).rejects.toMatchObject(CHANGED);
    await expect(requestVisualRedo(db, holder, postId, { photoMode: 'keep', contentStamp: staleTab }, NOW)).rejects.toMatchObject(CHANGED);
    await expect(decidePost(db, holder, postId, { type: 'requestChanges', note: 'Raccourcir', contentStamp: staleTab }, NOW)).rejects.toMatchObject(CHANGED);
    await expect(decidePost(db, holder, postId, { type: 'refuse', reason: 'deja_traite', contentStamp: staleTab }, NOW)).rejects.toMatchObject(CHANGED);

    const after = await getPostDetail(db, holder, postId, NOW);
    expect(after.media.map((m) => m.assetId)[0]).toBe(first?.assetId);
    expect(after.media).toHaveLength(2);
    expect(after.firstComment).toBeNull();
    expect(after.status).toBe('a_valider');
  });

  it('variante : une retouche par l’IA ne part pas d’une version périmée, sans appel au modèle', async () => {
    const postId = await newPost({ body: 'Version 1' });
    const staleTab = await stampOf(postId);
    await editPostText(db, delegate, postId, 'Version 2', NOW);
    const model = new FakeModel();
    await expect(assistPost(db, model, holder, postId, 'raccourcir', NOW, 0.86, { contentStamp: staleTab })).rejects.toMatchObject(CHANGED);
    expect(model.calls).toHaveLength(0);
  });

  it('variante : un commentaire changé dans un autre onglet n’est pas écrasé', async () => {
    const postId = await newPost({ first_comment: 'Le lien du guide' });
    const staleTab = await stampOf(postId);
    await setFirstComment(db, delegate, postId, 'Le bon lien du guide', NOW);
    await expect(setFirstComment(db, holder, postId, 'Ancien lien', NOW, { contentStamp: staleTab })).rejects.toMatchObject(CHANGED);
    expect((await getPostDetail(db, holder, postId, NOW)).firstComment).toBe('Le bon lien du guide');
  });

  it('variante : « Réessayer » depuis un onglet périmé ne publie pas un texte que la personne n’a pas vu', async () => {
    const postId = await newPost({ status: 'erreur', scheduled_at: new Date('2026-11-16T08:55:00Z') });
    const staleTab = await stampOf(postId);
    await editPostText(db, delegate, postId, 'Texte corrigé pendant la panne', NOW);
    await expect(retryPublicationOutcome(db, holder, postId, NOW, { contentStamp: staleTab })).rejects.toMatchObject(CHANGED);
    expect((await getPostDetail(db, holder, postId, NOW)).status).toBe('erreur');
  });

  it('la version affichée, elle, s’enregistre normalement', async () => {
    const postId = await newPost();
    await expect(editPostText(db, holder, postId, 'Nouveau texte', NOW, { contentStamp: await stampOf(postId) })).resolves.toMatchObject({ revision: 2 });
    await expect(setFirstComment(db, holder, postId, 'Commentaire', NOW, { contentStamp: await stampOf(postId) })).resolves.toBeUndefined();
    await expect(addPostPhotos(db, noMedia, holder, postId, [{ bytes: PNG, mime: 'image/png' }], NOW, { contentStamp: await stampOf(postId) })).resolves.toBe(1);
  });
});

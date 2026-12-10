/**
 * M4 : vidéo fournie par le client et sondage, à la place des images ; l'empreinte du contenu
 * validé tient compte du sondage.
 */
import { FakeModel } from '@posts-auto/ai';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaWriter } from '../exchange/exchange.ts';
import { fakeMp4 } from '../media/fake-mp4.ts';
import { requestVisualRedo } from '../visuals/visual-requests.ts';
import { proposePoll } from './assist.ts';
import { currentContentStamp } from './content-stamp.ts';
import { addPostVideo, cleanPoll, setPostPoll } from './post-formats.ts';
import { addPostPhotos } from './post-media.ts';
import { getPostDetail } from './post-queries.ts';

let db: Database;
let workspaceId: string;
let accountId: string;
let holder: string;
const NOW = new Date('2026-11-16T09:00:00Z');
const stored = new Map<string, Uint8Array>();
const media: MediaWriter = { write: async (key, bytes) => void stored.set(key, bytes) };
const gif = (label: string) => ({ bytes: new Uint8Array(Buffer.from(`GIF89a${label}`)), altText: label });
const poll = { question: 'Quel réflexe oubliez-vous le plus ?', options: ['Aérer', 'Ranger', ''], duration: 'SEVEN_DAYS' };

beforeAll(async () => {
  db = await openTestDatabase();
  workspaceId = (await createOrganization(db)).workspaceIds[0] as string;
  holder = await createUser(db, 'titulaire');
  await addMember(db, workspaceId, holder, 'contributor');
  accountId = await createAccount(db, workspaceId, { holder_user_id: holder });
});
afterAll(() => closeTestDatabase(db));

let slot = 0;
const newPost = () => {
  slot += 1;
  return createPost(db, workspaceId, accountId, { scheduled_at: new Date(Date.UTC(2026, 10, 17 + slot, 11)) });
};
const mediaOf = (postId: string) =>
  asSystem(db, (trx) => trx.selectFrom('post_media as pm').innerJoin('media_assets as m', 'm.id', 'pm.asset_id').select(['m.mime', 'pm.alt_text', 'pm.position']).where('pm.post_id', '=', postId).execute());

describe('vidéo du client (M4)', () => {
  it('remplace les images, est stockée, puis refuse photos, visuel et sondage', async () => {
    const postId = await newPost();
    await addPostPhotos(db, media, holder, postId, [gif('A'), gif('B')], NOW);
    expect(await addPostVideo(db, media, holder, postId, { bytes: fakeMp4(42), title: '  Chantier  de Lyon ' }, NOW)).toBe(42);
    expect(await mediaOf(postId)).toEqual([{ mime: 'video/mp4', alt_text: 'Chantier de Lyon', position: 1 }]);
    expect([...stored.keys()].some((key) => key.endsWith('.mp4') && key.includes(postId))).toBe(true);

    await expect(addPostPhotos(db, media, holder, postId, [gif('C')], NOW)).rejects.toMatchObject({ code: 'photo_sur_format' });
    await expect(setPostPoll(db, holder, postId, poll, NOW)).rejects.toMatchObject({ code: 'sondage_sur_video' });
    await expect(requestVisualRedo(db, holder, postId, { photoMode: 'none' }, NOW)).rejects.toMatchObject({ code: 'visuel_sur_format' });
    const detail = await getPostDetail(db, holder, postId, NOW);
    expect(detail.media.map((m) => m.isVideo)).toEqual([true]);
  });

  it('refuse un fichier qui n’est pas un MP4 valable, sans rien toucher au post', async () => {
    const postId = await newPost();
    await addPostPhotos(db, media, holder, postId, [gif('A')], NOW);
    await expect(addPostVideo(db, media, holder, postId, { bytes: fakeMp4(1) }, NOW)).rejects.toMatchObject({ code: 'video_too_short' });
    await expect(addPostVideo(db, media, holder, postId, { bytes: new Uint8Array(Buffer.from('GIF89a')) }, NOW)).rejects.toMatchObject({ code: 'video_unsupported' });
    expect(await mediaOf(postId)).toHaveLength(1);
  });
});

describe('sondage (M4)', () => {
  it('nettoie et contrôle la saisie : 2 à 4 réponses distinctes, limites de LinkedIn', () => {
    expect(cleanPoll(poll)).toEqual({ question: poll.question, options: ['Aérer', 'Ranger'], duration: 'SEVEN_DAYS' });
    expect(() => cleanPoll({ ...poll, options: ['Seule'] })).toThrow(expect.objectContaining({ code: 'sondage_reponses' }));
    expect(() => cleanPoll({ ...poll, options: ['Oui', 'oui'] })).toThrow(expect.objectContaining({ code: 'sondage_doublon' }));
    expect(() => cleanPoll({ ...poll, options: ['x'.repeat(31), 'Non'] })).toThrow(expect.objectContaining({ code: 'sondage_reponse_longue' }));
    expect(() => cleanPoll({ ...poll, question: 'q'.repeat(141) })).toThrow(expect.objectContaining({ code: 'sondage_question_longue' }));
    expect(() => cleanPoll({ ...poll, duration: 'UN_MOIS' })).toThrow(expect.objectContaining({ code: 'sondage_duree' }));
  });

  it('remplace les images, change l’empreinte du contenu validé, se retire', async () => {
    const postId = await newPost();
    await addPostPhotos(db, media, holder, postId, [gif('A')], NOW);
    const stamp = () => asSystem(db, async (trx) => currentContentStamp(trx, await trx.selectFrom('posts').select(['id', 'current_version_id', 'first_comment']).where('id', '=', postId).executeTakeFirstOrThrow()));
    await setPostPoll(db, holder, postId, poll, NOW);
    expect(await mediaOf(postId)).toEqual([]);
    const withPoll = await stamp();
    await setPostPoll(db, holder, postId, { ...poll, duration: 'ONE_DAY' }, NOW);
    expect(await stamp()).not.toBe(withPoll);
    expect((await getPostDetail(db, holder, postId, NOW)).poll).toEqual({ question: poll.question, options: ['Aérer', 'Ranger'], duration: 'ONE_DAY' });
    await expect(addPostVideo(db, media, holder, postId, { bytes: fakeMp4(30) }, NOW)).rejects.toMatchObject({ code: 'video_sur_sondage' });
    await setPostPoll(db, holder, postId, null, NOW);
    expect((await getPostDetail(db, holder, postId, NOW)).poll).toBeNull();
  });

  it('proposé par l’IA à partir du texte du post', async () => {
    const postId = await newPost();
    const model = new FakeModel();
    await proposePoll(db, model, holder, postId, NOW);
    expect(model.calls[0]?.task).toContain('Propose un sondage');
    const detail = await getPostDetail(db, holder, postId, NOW);
    expect(detail.poll?.options).toHaveLength(3);
    expect(detail.poll?.duration).toBe('SEVEN_DAYS');
  });
});

describe('relais du post de la page (M10)', () => {
  it('ne prend ni photo, ni visuel, ni vidéo, ni sondage : LinkedIn les refuserait à la publication', async () => {
    const pagePost = await newPost();
    const relay = await newPost();
    await asSystem(db, (trx) => trx.updateTable('posts').set({ reshare_of_post_id: pagePost }).where('id', '=', relay).execute());
    await expect(addPostPhotos(db, media, holder, relay, [gif('R')], NOW)).rejects.toMatchObject({ code: 'format_sur_relais' });
    await expect(requestVisualRedo(db, holder, relay, { photoMode: 'none' }, NOW)).rejects.toMatchObject({ code: 'format_sur_relais' });
    await expect(addPostVideo(db, media, holder, relay, { bytes: fakeMp4(10) }, NOW)).rejects.toMatchObject({ code: 'format_sur_relais' });
    await expect(setPostPoll(db, holder, relay, poll, NOW)).rejects.toMatchObject({ code: 'format_sur_relais' });
    expect(await mediaOf(relay)).toEqual([]);
  });
});

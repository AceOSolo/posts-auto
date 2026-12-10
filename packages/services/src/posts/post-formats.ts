/**
 * M4 (docs/cadrage/02-ce-qui-manque.md) : vidéo fournie par le client et sondage. LinkedIn
 * publie un seul format par post : la vidéo ou le sondage remplace photos, visuel et carrousel.
 * Mêmes droits et même règle que pour les photos (RÈG-07).
 */
import { randomUUID } from 'node:crypto';
import { type Database, type Tx, asUser } from '@posts-auto/db';
import { POLL_LIMITS, type PollDuration } from '@posts-auto/linkedin';
import { audit } from '../audit.ts';
import { RefusedError } from '../errors.ts';
import type { MediaWriter } from '../exchange/exchange.ts';
import { checkVideo } from '../media/video-check.ts';
import { type ShownContent, editablePost } from './post-media.ts';
import type { PostPoll } from './post-queries.ts';

export const POLL_DURATIONS: readonly PollDuration[] = ['ONE_DAY', 'THREE_DAYS', 'SEVEN_DAYS', 'FOURTEEN_DAYS'];

const VIDEO_REFUSALS: Record<string, string> = {
  video_unsupported: 'Envoyez une vidéo MP4.',
  video_too_small: 'Vidéo trop légère pour LinkedIn (75 Ko au moins).',
  video_too_large: 'Vidéo trop lourde : 200 Mo au plus.',
  video_too_short: 'Vidéo trop courte : 3 secondes au moins.',
  video_too_long: 'Vidéo trop longue : 30 minutes au plus.',
  video_unreadable: 'Durée de la vidéo illisible : réenregistrez-la en MP4.',
};

/** Raison d'un refus de vidéo, en français (page du post et demande de post). */
export function videoRefusal(code: string): string {
  return VIDEO_REFUSALS[code] ?? 'Vidéo refusée.';
}

/** Le post a-t-il une vidéo ou un sondage ? Ces formats excluent photos et visuels. */
export async function exclusiveFormatOf(trx: Tx, postId: string): Promise<'video' | 'sondage' | 'relais' | null> {
  const post = await trx.selectFrom('posts').select(['poll', 'reshare_of_post_id']).where('id', '=', postId).executeTakeFirst();
  // Un relais repartage le post de la page : LinkedIn n'y accepte ni média ni sondage.
  if (post?.reshare_of_post_id != null) return 'relais';
  if (post?.poll !== null && post?.poll !== undefined) return 'sondage';
  const video = await trx
    .selectFrom('post_media as pm')
    .innerJoin('media_assets as m', 'm.id', 'pm.asset_id')
    .select('pm.id')
    .where('pm.post_id', '=', postId)
    .where('m.mime', '=', 'video/mp4')
    .executeTakeFirst();
  return video === undefined ? null : 'video';
}

/** Retire images, visuel et carrousel, et toute préparation de visuel en cours. */
async function clearMedia(trx: Tx, postId: string): Promise<void> {
  await trx.deleteFrom('post_media').where('post_id', '=', postId).execute();
  await trx.deleteFrom('visual_tasks').where('post_id', '=', postId).execute();
}

export const RELAY_REFUSAL = 'Ce post relaie celui de la page : il part sans photo, visuel, vidéo ni sondage.';

/** Ajoute la vidéo du client au post ; elle remplace les images. Rend sa durée en secondes. */
export async function addPostVideo(
  db: Database,
  media: MediaWriter,
  userId: string,
  postId: string,
  video: { readonly bytes: Uint8Array; readonly title?: string | null },
  now: Date,
  shown: ShownContent = {},
): Promise<number> {
  const check = checkVideo(video.bytes);
  if (!check.ok) throw new RefusedError(check.code, videoRefusal(check.code));
  return asUser(db, userId, async (trx) => {
    const { post } = await editablePost(trx, userId, postId, now, 'Vidéo ajoutée par une personne non déléguée : nouvelle validation nécessaire', shown.contentStamp);
    const format = await exclusiveFormatOf(trx, post.id);
    if (format === 'relais') throw new RefusedError('format_sur_relais', RELAY_REFUSAL);
    if (format === 'sondage') throw new RefusedError('video_sur_sondage', 'Ce post est un sondage : retirez-le pour ajouter une vidéo.');
    const assetId = randomUUID();
    const storageKey = `${post.workspace_id}/posts/${post.id}/${assetId}.mp4`;
    await media.write(storageKey, video.bytes);
    await clearMedia(trx, post.id);
    await trx.insertInto('media_assets').values({ id: assetId, workspace_id: post.workspace_id, kind: 'upload', storage_key: storageKey, mime: 'video/mp4', bytes: video.bytes.length }).execute();
    const title = video.title?.replace(/\s+/g, ' ').trim().slice(0, 200) || null;
    await trx.insertInto('post_media').values({ workspace_id: post.workspace_id, post_id: post.id, asset_id: assetId, position: 1, alt_text: title }).execute();
    await audit(trx, { workspaceId: post.workspace_id, actorUserId: userId, action: 'post.video_ajoutee', entity: 'post', entityId: post.id, details: { bytes: video.bytes.length, seconds: Math.round(check.seconds) }, at: now });
    return check.seconds;
  });
}

/** Contrôle et nettoie un sondage saisi : question, 2 à 4 réponses non vides, durée connue. */
export function cleanPoll(input: { readonly question: string; readonly options: readonly string[]; readonly duration: string }): PostPoll {
  const question = input.question.replace(/\s+/g, ' ').trim();
  const options = input.options.map((o) => o.replace(/\s+/g, ' ').trim()).filter((o) => o !== '');
  if (question === '') throw new RefusedError('sondage_question', 'Écrivez la question du sondage.');
  if (question.length > POLL_LIMITS.question) throw new RefusedError('sondage_question_longue', `La question tient en ${POLL_LIMITS.question} caractères au plus.`);
  if (options.length < POLL_LIMITS.minOptions || options.length > POLL_LIMITS.maxOptions) throw new RefusedError('sondage_reponses', 'Un sondage a de 2 à 4 réponses.');
  if (options.some((o) => o.length > POLL_LIMITS.option)) throw new RefusedError('sondage_reponse_longue', `Chaque réponse tient en ${POLL_LIMITS.option} caractères au plus.`);
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new RefusedError('sondage_doublon', 'Deux réponses sont identiques.');
  if (!POLL_DURATIONS.includes(input.duration as PollDuration)) throw new RefusedError('sondage_duree', 'Choisissez la durée du sondage.');
  return { question, options, duration: input.duration as PollDuration };
}

/** Fait du post un sondage (il remplace les images), ou retire le sondage (`null`). */
export async function setPostPoll(
  db: Database,
  userId: string,
  postId: string,
  input: { readonly question: string; readonly options: readonly string[]; readonly duration: string } | null,
  now: Date,
  shown: ShownContent = {},
): Promise<void> {
  const poll = input === null ? null : cleanPoll(input);
  await asUser(db, userId, async (trx) => {
    const { post } = await editablePost(trx, userId, postId, now, 'Sondage modifié par une personne non déléguée : nouvelle validation nécessaire', shown.contentStamp);
    if (poll !== null) {
      const format = await exclusiveFormatOf(trx, post.id);
      if (format === 'relais') throw new RefusedError('format_sur_relais', RELAY_REFUSAL);
      if (format === 'video') throw new RefusedError('sondage_sur_video', 'Ce post a une vidéo : retirez-la pour en faire un sondage.');
      await clearMedia(trx, post.id);
    }
    await trx
      .updateTable('posts')
      .set({ poll: poll === null ? null : JSON.stringify(poll) })
      .where('id', '=', post.id)
      .execute();
    await audit(trx, { workspaceId: post.workspace_id, actorUserId: userId, action: poll === null ? 'post.sondage_retire' : 'post.sondage', entity: 'post', entityId: post.id, details: poll === null ? {} : { options: poll.options.length, duration: poll.duration }, at: now });
  });
}

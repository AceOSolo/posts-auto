/**
 * Photos d'un post, gérées par le titulaire ou l'équipe (VIS-09, VIS-13, REC-11) : ajout,
 * retrait, changement d'ordre (la n°1 est la couverture).
 *
 * Mêmes droits et même règle que pour le texte (RÈG-07) : modifier les photos d'un post
 * validé quand on n'est ni titulaire ni délégué le renvoie en validation.
 * Mêmes contrôles que l'API d'échange (SEC-07) : type réel, 10 Mo, métadonnées retirées.
 */
import { randomUUID } from 'node:crypto';
import { applyPostCommand, onTextEdited } from '@posts-auto/core';
import { type Database, type Tx, asUser } from '@posts-auto/db';
import { MEDIA_MISSING_MESSAGE } from '@posts-auto/linkedin';
import { sql } from 'kysely';
import { type Access, canEditPost, loadAccess } from '../access.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import type { MediaWriter } from '../exchange/exchange.ts';
import { type ImageMime, checkImage } from '../media/image-check.ts';
import { assertContentUnchanged } from './content-stamp.ts';
import { RELAY_REFUSAL, exclusiveFormatOf } from './post-formats.ts';
import { recoverSlot } from './slot-recovery.ts';

export const MAX_PHOTOS_PER_POST = 9;
const EXTENSIONS: Record<ImageMime, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif' };

export interface UploadedPhoto {
  readonly bytes: Uint8Array;
  readonly mime?: string;
  readonly altText?: string;
}

interface EditablePost {
  readonly id: string;
  readonly workspace_id: string;
  readonly account_id: string;
  readonly status: Parameters<typeof onTextEdited>[0]['status'];
}

/** Issue de la dernière tentative d'envoi ; « unknown » : le post existe peut-être sur LinkedIn. */
export async function lastAttemptOutcome(trx: Tx, postId: string): Promise<string | null> {
  const last = await trx.selectFrom('publish_attempts').select('outcome').where('post_id', '=', postId).orderBy('attempt', 'desc').limit(1).executeTakeFirst();
  return last?.outcome ?? null;
}

/**
 * PUB-03 : renvoyer en validation un post à l'issue incertaine le ferait repartir sans que
 * personne n'ait vérifié LinkedIn : il faut d'abord dire s'il est en ligne ou non.
 */
export async function refuseReviewWhileUncertain(trx: Tx, postId: string): Promise<void> {
  if ((await lastAttemptOutcome(trx, postId)) === 'unknown') {
    throw new RefusedError('publication_a_verifier', 'Vérifiez d’abord sur LinkedIn si ce post est en ligne.');
  }
}

/** Charge le post, vérifie le droit de le modifier, applique RÈG-07 si besoin (photos et visuels). */
export async function editablePost(
  trx: Tx,
  userId: string,
  postId: string,
  now: Date,
  reason = 'Photos modifiées par une personne non déléguée : nouvelle validation nécessaire',
  shownStamp?: string,
): Promise<{ post: EditablePost; access: Access }> {
  const post = await trx
    .selectFrom('posts')
    .select(['id', 'workspace_id', 'account_id', 'status', 'scheduled_at', 'must_publish_by', 'current_version_id', 'first_comment'])
    .where('id', '=', postId)
    .forUpdate()
    .executeTakeFirst();
  if (post === undefined) throw new NotFoundError('Post');
  const access = await loadAccess(trx, userId, post.workspace_id, post.account_id);
  if (!canEditPost(access)) throw new ForbiddenError('editMedia');
  const edit = onTextEdited({ status: post.status, hasBlockingMarkers: false }, access.actor, now);
  if (!edit.allowed) throw new RefusedError('not_editable', 'Ce post ne peut plus être modifié ici (déjà parti ou sorti du circuit).');
  await assertContentUnchanged(trx, post, shownStamp);
  if (edit.statusChange !== null) {
    if (post.status === 'erreur') await refuseReviewWhileUncertain(trx, post.id);
    // En erreur ou en reprise, le post n'occupait plus son créneau : il a pu être repris.
    const slot = post.status === 'erreur' || post.status === 'modif' ? await recoverSlot(trx, post, now) : ({ kind: 'free' } as const);
    await trx
      .updateTable('posts')
      .set({
        status: edit.statusChange.to,
        ...(slot.kind !== 'free' && { scheduled_at: slot.at, week_start: slot.weekStart }),
        // Revenu en validation, un post en erreur n'a plus de relance programmée.
        ...(post.status === 'erreur' && { next_publish_attempt_at: null, publish_resume_until: null }),
      })
      .where('id', '=', post.id)
      .execute();
    await trx
      .insertInto('post_status_history')
      .values({
        workspace_id: post.workspace_id,
        post_id: post.id,
        from_status: edit.statusChange.from,
        to_status: edit.statusChange.to,
        actor_kind: 'user',
        actor_user_id: userId,
        reason,
        at: now,
      })
      .execute();
    if (edit.statusChange.to === 'a_valider') await sql`select app.notify_back_to_validation(${post.id}::uuid, 'modification')`.execute(trx);
  }
  return { post, access };
}

/**
 * Y1-01 : la personne a confirmé qu'un nouveau visuel annule la validation. Le post quitte l'état
 * validé dans la transaction de sa demande, quel que soit le temps de préparation. Sans effet si
 * `editablePost` l'a déjà renvoyé en validation (RÈG-07). À appeler sur une ligne verrouillée.
 */
export async function withdrawValidationForNewVisual(trx: Tx, post: Pick<EditablePost, 'id' | 'workspace_id'>, access: Access, reason: string, now: Date): Promise<void> {
  const current = await trx.selectFrom('posts').select('status').where('id', '=', post.id).executeTakeFirstOrThrow();
  if (current.status !== 'valide') return;
  const result = applyPostCommand({ status: 'valide', hasBlockingMarkers: false }, { type: 'withdraw', reason }, access.actor, now);
  if (!result.ok) throw new ForbiddenError('withdraw');
  await trx
    .updateTable('posts')
    .set({ status: result.status, reminders_sent: [], next_publish_attempt_at: null, publish_lease_until: null, publish_resume_until: null, last_error: null, published_manually: false, manual_send_id: null })
    .where('id', '=', post.id)
    .execute();
  await trx
    .insertInto('post_status_history')
    .values({ workspace_id: post.workspace_id, post_id: post.id, from_status: 'valide', to_status: result.status, actor_kind: 'user', actor_user_id: access.userId, reason, at: now })
    .execute();
  await sql`select app.notify_back_to_validation(${post.id}::uuid, 'visuel_demande')`.execute(trx);
}

/** L'image manquante a été retirée ou remplacée : son message d'erreur n'a plus lieu d'être. */
async function clearMissingMediaError(trx: Tx, postId: string): Promise<void> {
  await trx
    .updateTable('posts')
    .set({ last_error: 'Les images du post ont changé : utilisez « Réessayer la publication ».' })
    .where('id', '=', postId)
    .where('status', '=', 'erreur')
    .where('last_error', '=', MEDIA_MISSING_MESSAGE)
    .execute();
}

async function photosOf(trx: Tx, postId: string) {
  return trx.selectFrom('post_media').select(['id', 'asset_id', 'position']).where('post_id', '=', postId).orderBy('position').execute();
}

/** Renumérote les photos 1, 2, 3… dans l'ordre donné (contrainte d'unicité contrôlée en fin de transaction). */
async function renumber(trx: Tx, ids: readonly string[]): Promise<void> {
  for (const [index, id] of ids.entries()) await trx.updateTable('post_media').set({ position: index + 1 }).where('id', '=', id).execute();
}

/** `contentStamp` : ce que la personne avait sous les yeux ; un post changé depuis est refusé. */
export interface ShownContent {
  readonly contentStamp?: string;
}

export async function addPostPhotos(db: Database, media: MediaWriter, userId: string, postId: string, photos: readonly UploadedPhoto[], now: Date, shown: ShownContent = {}): Promise<number> {
  if (photos.length === 0) throw new RefusedError('aucune_photo', 'Choisissez au moins une photo.');
  const checked = photos.map((photo, index) => {
    const result = checkImage(photo.bytes, photo.mime);
    if (!result.ok) throw new RefusedError(result.code, `Photo n°${index + 1} refusée.`);
    return { ...photo, mime: result.mime, bytes: result.bytes };
  });

  return asUser(db, userId, async (trx) => {
    const { post } = await editablePost(trx, userId, postId, now, undefined, shown.contentStamp);
    const existing = await photosOf(trx, post.id);
    // VIS-10 : LinkedIn publie soit un document, soit des images : la photo ne partirait pas.
    const carousel = await trx
      .selectFrom('post_media as pm')
      .innerJoin('media_assets as m', 'm.id', 'pm.asset_id')
      .select('pm.id')
      .where('pm.post_id', '=', post.id)
      .where('m.mime', '=', 'application/pdf')
      .executeTakeFirst();
    if (carousel !== undefined) throw new RefusedError('photo_sur_carrousel', 'Ce post est un carrousel PDF : retirez-le pour ajouter des photos.');
    // M4 : une vidéo ou un sondage ne s'accompagne pas de photos.
    const format = await exclusiveFormatOf(trx, post.id);
    if (format === 'relais') throw new RefusedError('format_sur_relais', RELAY_REFUSAL);
    if (format !== null) throw new RefusedError('photo_sur_format', format === 'video' ? 'Ce post a une vidéo : retirez-la pour ajouter des photos.' : 'Ce post est un sondage : retirez-le pour ajouter des photos.');
    if (existing.length + checked.length > MAX_PHOTOS_PER_POST) {
      throw new RefusedError('too_many_images', `Au plus ${MAX_PHOTOS_PER_POST} photos par post.`);
    }
    for (const [index, photo] of checked.entries()) {
      const position = existing.length + index + 1;
      // Le fichier porte l'identifiant de l'image : aucun risque de collision entre deux ajouts simultanés.
      const assetId = randomUUID();
      const storageKey = `${post.workspace_id}/posts/${post.id}/${assetId}.${EXTENSIONS[photo.mime]}`;
      await media.write(storageKey, photo.bytes);
      await trx
        .insertInto('media_assets')
        .values({ id: assetId, workspace_id: post.workspace_id, kind: 'upload', storage_key: storageKey, mime: photo.mime, bytes: photo.bytes.length })
        .execute();
      await trx
        .insertInto('post_media')
        .values({ workspace_id: post.workspace_id, post_id: post.id, asset_id: assetId, position, alt_text: photo.altText?.trim() || null })
        .execute();
    }
    await clearMissingMediaError(trx, post.id);
    return existing.length + checked.length;
  });
}

export async function removePostPhoto(db: Database, userId: string, postId: string, assetId: string, now: Date, shown: ShownContent = {}): Promise<void> {
  await asUser(db, userId, async (trx) => {
    const { post } = await editablePost(trx, userId, postId, now, undefined, shown.contentStamp);
    const photos = await photosOf(trx, post.id);
    const target = photos.find((photo) => photo.asset_id === assetId);
    if (target === undefined) throw new NotFoundError('Photo');
    await trx.deleteFrom('post_media').where('id', '=', target.id).execute();
    await renumber(trx, photos.filter((photo) => photo.id !== target.id).map((photo) => photo.id));
    await clearMissingMediaError(trx, post.id);
  });
}

/** Avance ou recule une photo d'un rang (flèches, sans JavaScript). */
export async function movePostPhoto(db: Database, userId: string, postId: string, assetId: string, direction: 'up' | 'down', now: Date, shown: ShownContent = {}): Promise<void> {
  await asUser(db, userId, async (trx) => {
    const { post } = await editablePost(trx, userId, postId, now, undefined, shown.contentStamp);
    const ids = (await photosOf(trx, post.id)).map((photo) => ({ id: photo.id, assetId: photo.asset_id }));
    const index = ids.findIndex((photo) => photo.assetId === assetId);
    if (index === -1) throw new NotFoundError('Photo');
    const swapWith = direction === 'up' ? index - 1 : index + 1;
    if (swapWith < 0 || swapWith >= ids.length) return;
    [ids[index], ids[swapWith]] = [ids[swapWith] as (typeof ids)[number], ids[index] as (typeof ids)[number]];
    await renumber(trx, ids.map((photo) => photo.id));
  });
}

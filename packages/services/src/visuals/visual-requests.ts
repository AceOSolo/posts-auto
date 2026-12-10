/**
 * « Refaire le visuel » (VIS-13) : la personne donne une consigne et choisit pour la photo
 * (la garder, en changer, s'en passer) ; le worker prépare le nouveau visuel, qui prend la
 * place de l'ancien. Sur un post sans visuel, la même demande en ajoute un.
 *
 * Mêmes droits que pour modifier les photos du post (matrice 3.3). Y1-01 : sur un post validé,
 * la demande confirmée écarte l'image actuelle et renvoie le post en validation dans sa propre
 * transaction, quelle que soit la personne : il ne peut plus partir avec cette image.
 */
import { type Database, asUser } from '@posts-auto/db';
import { sql } from 'kysely';
import { audit } from '../audit.ts';
import { assertAiAllowed } from '../billing/allowance.ts';
import { RefusedError } from '../errors.ts';
import { RELAY_REFUSAL, exclusiveFormatOf } from '../posts/post-formats.ts';
import { MAX_PHOTOS_PER_POST, editablePost, withdrawValidationForNewVisual } from '../posts/post-media.ts';

export type PhotoMode = 'keep' | 'new' | 'none';
export const PHOTO_MODES: readonly PhotoMode[] = ['keep', 'new', 'none'];
/** Chaque visuel refait coûte un appel à l'IA, parfois une image : 20 par personne et par heure. */
export const VISUAL_REDO_MAX_PER_HOUR = 20;
const VISUAL_STATUSES = ['brouillon', 'a_valider', 'modif', 'valide'];
const DISCARDED_VISUAL_REASON = 'Nouveau visuel demandé : l’image actuelle est écartée, nouvelle validation nécessaire';

export async function requestVisualRedo(
  db: Database,
  userId: string,
  postId: string,
  input: {
    readonly instruction?: string | null;
    readonly photoMode: PhotoMode;
    /** Ce que la personne a sous les yeux : un post changé depuis est refusé. */
    readonly contentStamp?: string;
    /** Post validé : la personne a confirmé que le nouveau visuel annule cette validation. */
    readonly confirmRevalidation?: boolean;
  },
  now: Date,
): Promise<void> {
  if (!PHOTO_MODES.includes(input.photoMode)) throw new RefusedError('photo_mode', 'Choix de photo inconnu.');
  const instruction = input.instruction?.replace(/\s+/g, ' ').trim().slice(0, 1000) || null;
  const visible = await asUser(db, userId, (trx) => trx.selectFrom('posts').select('workspace_id').where('id', '=', postId).executeTakeFirst());
  if (visible !== undefined) await assertAiAllowed(db, userId, visible.workspace_id, now);
  await asUser(db, userId, async (trx) => {
    const status = await trx.selectFrom('posts').select('status').where('id', '=', postId).forUpdate().executeTakeFirst();
    if (status !== undefined && !VISUAL_STATUSES.includes(status.status)) {
      throw new RefusedError('not_editable', 'Le visuel de ce post ne peut plus changer (déjà parti ou sorti du circuit).');
    }
    if (status?.status === 'valide' && input.confirmRevalidation !== true) {
      throw new RefusedError('visuel_a_confirmer', 'Ce post est validé : confirmez que le nouveau visuel annule cette validation.');
    }
    // M4 : une vidéo ou un sondage part sans visuel.
    const format = await exclusiveFormatOf(trx, postId);
    if (format === 'relais') throw new RefusedError('format_sur_relais', RELAY_REFUSAL);
    if (format !== null) throw new RefusedError('visuel_sur_format', 'Ce post est une vidéo ou un sondage : il part sans visuel.');
    const wasValidated = status?.status === 'valide';
    const { post, access } = await editablePost(trx, userId, postId, now, 'Visuel demandé par une personne non déléguée : nouvelle validation nécessaire', input.contentStamp);

    const recent = await trx
      .selectFrom('audit_log')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('actor_user_id', '=', userId)
      .where('action', '=', 'post.visuel_refait')
      .where('at', '>', new Date(now.getTime() - 3_600_000))
      .executeTakeFirstOrThrow();
    if (Number(recent.n) >= VISUAL_REDO_MAX_PER_HOUR) throw new RefusedError('trop_de_visuels', 'Trop de visuels demandés : réessayez dans une heure.');

    // Un visuel ajouté à un post qui n'en a pas prend une place : neuf images au plus.
    const media = await trx
      .selectFrom('post_media as pm')
      .innerJoin('media_assets as m', 'm.id', 'pm.asset_id')
      .select('m.kind')
      .where('pm.post_id', '=', post.id)
      .execute();
    const hasVisual = media.some((m) => m.kind === 'rendered');
    if (!hasVisual && media.length >= MAX_PHOTOS_PER_POST) throw new RefusedError('too_many_images', `Au plus ${MAX_PHOTOS_PER_POST} images par post : retirez-en une d’abord.`);

    const task = { reason: hasVisual ? ('redo' as const) : ('new' as const), instruction, photo_mode: input.photoMode, requested_by: userId };
    await trx
      .insertInto('visual_tasks')
      .values({ post_id: post.id, workspace_id: post.workspace_id, ...task, from_validated: wasValidated, created_at: now })
      // Une demande relancée garde la mémoire de la validation qu'elle a annulée.
      .onConflict((oc) => oc.column('post_id').doUpdateSet({ ...task, from_validated: sql<boolean>`visual_tasks.from_validated or excluded.from_validated`, attempts: 0, lease_until: null, failed_at: null, error: null, held_at: null, created_at: now }))
      .execute();
    if (wasValidated) await withdrawValidationForNewVisual(trx, post, access, DISCARDED_VISUAL_REASON, now);
    await audit(trx, { workspaceId: post.workspace_id, actorUserId: userId, action: 'post.visuel_refait', entity: 'post', entityId: post.id, details: { photoMode: input.photoMode, instruction: instruction !== null }, at: now });
  });
}

/** État d'un visuel demandé : en préparation, suspendu faute d'IA, ou en échec (avec l'erreur). */
export interface VisualTaskState {
  readonly status: 'pending' | 'held' | 'failed';
  readonly instruction: string | null;
  readonly photoMode: PhotoMode;
  readonly error: string | null;
  readonly requestedAt: Date;
}

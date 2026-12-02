/**
 * Une image qui reprend le texte du post doit correspondre au texte qui part. Quand le texte
 * change, ou quand le rendu signale un défaut, l'image est « à revoir » : une personne qui décide
 * la refait ou la garde expressément, pour cette version précise du texte.
 *
 * Seuls les visuels rendus depuis un modèle (image ou carrousel) sont concernés : une photo
 * déposée ne reprend pas le texte du post.
 */
import type { Tx } from '@posts-auto/db';
import { sql } from 'kysely';

/** S'écrit sur une requête où `p` est le post. */
export const visualNeedsReviewSql = sql<boolean>`exists (
  select 1
  from post_media review_pm
  join media_assets review_m on review_m.id = review_pm.asset_id
  where review_pm.post_id = p.id
    and review_m.kind = 'rendered'
    and review_pm.visual_kept_version_id is distinct from p.current_version_id
    and (
      review_pm.visual_text_version_id is distinct from p.current_version_id
      or coalesce(review_m.render_content -> 'issues', '[]'::jsonb) <> '[]'::jsonb
    )
)`;

export async function needsVisualReview(trx: Tx, postId: string): Promise<boolean> {
  const row = await trx.selectFrom('posts as p').select(visualNeedsReviewSql.as('needed')).where('p.id', '=', postId).executeTakeFirstOrThrow();
  return row.needed;
}

/**
 * Un nouveau visuel a été demandé et n'est pas réglé : l'image actuelle est écartée. Tant que la
 * demande existe (en préparation ou en échec), le post ne part pas. S'écrit sur une requête où `p`
 * est le post.
 */
export const visualRequestOpenSql = sql<boolean>`exists (select 1 from visual_tasks open_task where open_task.post_id = p.id)`;

export async function hasOpenVisualRequest(trx: Tx, postId: string): Promise<boolean> {
  const row = await trx.selectFrom('posts as p').select(visualRequestOpenSql.as('open')).where('p.id', '=', postId).executeTakeFirstOrThrow();
  return row.open;
}

/** Le post porte-t-il un visuel rendu ? Il reprend alors des mots du texte. */
export async function hasRenderedVisual(trx: Tx, postId: string): Promise<boolean> {
  const row = await trx
    .selectFrom('post_media as pm')
    .innerJoin('media_assets as m', 'm.id', 'pm.asset_id')
    .select('pm.id')
    .where('pm.post_id', '=', postId)
    .where('m.kind', '=', 'rendered')
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/** La personne qui décide garde l'image telle quelle pour cette version du texte. */
export async function keepVisualForVersion(trx: Tx, postId: string, versionId: string): Promise<void> {
  const rendered = await trx
    .selectFrom('post_media as pm')
    .innerJoin('media_assets as m', 'm.id', 'pm.asset_id')
    .select('pm.id')
    .where('pm.post_id', '=', postId)
    .where('m.kind', '=', 'rendered')
    .execute();
  if (rendered.length === 0) return;
  await trx.updateTable('post_media').set({ visual_kept_version_id: versionId }).where('id', 'in', rendered.map((row) => row.id)).execute();
}

export interface VisualReview {
  /** L'image a été préparée à partir d'un texte qui a changé depuis. */
  readonly textChanged: boolean;
  /** Défauts relevés au rendu (texte coupé, zone vide, contraste). */
  readonly issues: readonly string[];
}

interface ReviewedMedia {
  readonly kind: string;
  readonly textVersionId: string | null;
  readonly keptVersionId: string | null;
  readonly visual: { readonly issues: readonly string[] } | null;
}

/** La même règle que `visualNeedsReviewSql`, avec ce qu'il faut dire à la personne. */
export function visualReviewOf(media: readonly ReviewedMedia[], currentVersionId: string | null): VisualReview | null {
  const pending = media.filter(
    (item) => item.kind === 'rendered' && item.keptVersionId !== currentVersionId && (item.textVersionId !== currentVersionId || (item.visual?.issues.length ?? 0) > 0),
  );
  if (pending.length === 0) return null;
  return {
    textChanged: pending.some((item) => item.textVersionId !== currentVersionId),
    issues: pending.flatMap((item) => item.visual?.issues ?? []),
  };
}

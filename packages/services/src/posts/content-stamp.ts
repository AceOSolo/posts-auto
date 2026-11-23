/**
 * Empreinte de ce qui partira sur LinkedIn : version du texte, visuels dans l'ordre, premier
 * commentaire. L'écran la transmet avec la validation : si le contenu a changé depuis
 * l'affichage, la validation est refusée (on ne valide que ce qu'on a lu).
 */
import { createHash } from 'node:crypto';
import type { Tx } from '@posts-auto/db';

export interface StampedContent {
  readonly versionId: string | null;
  readonly firstComment: string | null;
  readonly media: readonly { readonly assetId: string; readonly position: number; readonly altText: string | null }[];
}

export function contentStamp(content: StampedContent): string {
  const media = [...content.media].sort((a, b) => a.position - b.position).map((item) => [item.assetId, item.position, item.altText]);
  return createHash('sha256')
    .update(JSON.stringify([content.versionId, content.firstComment, media]))
    .digest('base64url');
}

/** Empreinte actuelle d'un post, lue dans la transaction qui le verrouille. */
export async function currentContentStamp(trx: Tx, post: { readonly id: string; readonly current_version_id: string | null; readonly first_comment: string | null }): Promise<string> {
  const rows = await trx.selectFrom('post_media').select(['asset_id', 'position', 'alt_text']).where('post_id', '=', post.id).execute();
  return contentStamp({
    versionId: post.current_version_id,
    firstComment: post.first_comment,
    media: rows.map((row) => ({ assetId: row.asset_id, position: row.position, altText: row.alt_text })),
  });
}

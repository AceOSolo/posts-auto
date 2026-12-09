/**
 * Empreinte de ce qui partira sur LinkedIn : version du texte, visuels dans l'ordre, premier
 * commentaire. L'écran la transmet avec la validation : si le contenu a changé depuis
 * l'affichage, la validation est refusée (on ne valide que ce qu'on a lu).
 */
import { createHash } from 'node:crypto';
import type { Tx } from '@posts-auto/db';
import { RefusedError } from '../errors.ts';

export interface StampedContent {
  readonly versionId: string | null;
  readonly firstComment: string | null;
  readonly media: readonly { readonly assetId: string; readonly position: number; readonly altText: string | null }[];
  /** M4 : sondage du post ; absent, l'empreinte reste celle d'avant les sondages. */
  readonly poll?: unknown;
}

export function contentStamp(content: StampedContent): string {
  const media = [...content.media].sort((a, b) => a.position - b.position).map((item) => [item.assetId, item.position, item.altText]);
  return createHash('sha256')
    .update(JSON.stringify(content.poll === undefined || content.poll === null ? [content.versionId, content.firstComment, media] : [content.versionId, content.firstComment, media, content.poll]))
    .digest('base64url');
}

/** Empreinte actuelle d'un post, lue dans la transaction qui le verrouille. */
export async function currentContentStamp(trx: Tx, post: { readonly id: string; readonly current_version_id: string | null; readonly first_comment: string | null }): Promise<string> {
  const rows = await trx.selectFrom('post_media').select(['asset_id', 'position', 'alt_text']).where('post_id', '=', post.id).execute();
  const { poll } = await trx.selectFrom('posts').select('poll').where('id', '=', post.id).executeTakeFirstOrThrow();
  return contentStamp({
    poll,
    versionId: post.current_version_id,
    firstComment: post.first_comment,
    media: rows.map((row) => ({ assetId: row.asset_id, position: row.position, altText: row.alt_text })),
  });
}

/**
 * Une écriture part de ce que la personne a sous les yeux : si le post a changé depuis, elle est
 * refusée (un onglet resté ouvert ne remplace jamais une version plus récente). À appeler sur la
 * ligne verrouillée. Sans empreinte (tâche système, API), rien n'est comparé.
 */
export async function assertContentUnchanged(
  trx: Tx,
  post: { readonly id: string; readonly current_version_id: string | null; readonly first_comment: string | null },
  shownStamp: string | undefined,
): Promise<void> {
  if (shownStamp === undefined) return;
  if (shownStamp !== (await currentContentStamp(trx, post))) {
    throw new RefusedError('contenu_change', 'Ce post a changé depuis son affichage : relisez-le avant de continuer.');
  }
}

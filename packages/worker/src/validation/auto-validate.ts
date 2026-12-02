/**
 * VAL-11 : « Publier sans me demander ». Toutes les minutes, valide les posts des comptes dont
 * le titulaire a donné son accord.
 *
 * Une seule condition décide de ce qui peut partir sans personne, `writtenAndUntouched` : le
 * post est ce que la rédaction a produit, et rien n'y a touché depuis. Tout ce qu'elle ne prouve
 * pas reste « à valider » : retouche du texte ou du commentaire, visuel refait, remplacé ou
 * transformé en carrousel, photos ajoutées, retirées ou déplacées, contenu reçu d'ailleurs.
 *
 * S'y ajoutent les conditions de départ : compte connecté et en publication automatique, créneau
 * à venir (RÈG-06 à RÈG-11).
 */
import { type PostOrigin, applyPostCommand } from '@posts-auto/core';
import { type Database, asSystem } from '@posts-auto/db';
import { visualNeedsReviewSql } from '@posts-auto/services';
import { sql } from 'kysely';

/**
 * Rédaction planifiée seulement : un post nourri par un contenu extérieur ou une idée déposée
 * (article, demande, e-mail) garde la validation humaine, dernier rempart contre l'injection de
 * consignes (M6).
 */
export const AUTO_VALIDATED_ORIGINS: readonly PostOrigin[] = ['planning', 'event', 'ai_idea'];

/**
 * Refus par défaut : chaque ligne doit être prouvée. S'écrit sur une requête où `p` est le post.
 * - la marque de la rédaction est présente (posée à la fin de sa transaction, retirée par la base
 *   à toute écriture sur le texte, le commentaire, les médias ou une demande de visuel) ;
 * - première version, d'une origine admise, sans signal de relecture ni passage à compléter ;
 * - un seul texte, écrit par l'IA sans intervention d'une personne, et aucun commentaire ;
 * - aucun geste d'une personne à l'historique, aucune demande de visuel ouverte ;
 * - seuls médias admis : l'image rendue par la rédaction pour ce texte, sans défaut.
 */
const writtenAndUntouched = sql<boolean>`(
  p.content_pristine
  and p.version_no = 1
  and p.origin in (${sql.join(AUTO_VALIDATED_ORIGINS.map((origin) => sql.lit(origin)))})
  and not p.needs_human_review
  and p.first_comment is null
  and not p.first_comment_has_markers
  and exists (
    select 1 from post_versions written
    where written.id = p.current_version_id
      and written.revision = 1
      and written.author_kind = 'ai'
      and written.author_user_id is null
      and not written.has_blocking_markers
  )
  and not exists (
    select 1 from post_versions other
    where other.post_id = p.id and other.id <> p.current_version_id
  )
  and not exists (
    select 1 from post_status_history gesture
    where gesture.post_id = p.id and gesture.actor_kind = 'user'
  )
  and not exists (select 1 from visual_tasks request where request.post_id = p.id)
  and not exists (
    select 1
    from post_media pm
    join media_assets m on m.id = pm.asset_id
    where pm.post_id = p.id
      and (
        m.kind <> 'rendered'
        or m.mime <> 'image/png'
        or pm.visual_text_version_id is distinct from p.current_version_id
        or coalesce(m.render_content -> 'issues', '[]'::jsonb) <> '[]'::jsonb
      )
  )
  and not ${visualNeedsReviewSql}
)`;

export interface AutoValidationDeps {
  readonly db: Database;
  readonly clock?: () => Date;
}

export async function runAutoValidationTick(deps: AutoValidationDeps): Promise<{ validated: string[] }> {
  const now = (deps.clock ?? (() => new Date()))();
  return asSystem(deps.db, async (trx) => {
    const posts = await trx
      .selectFrom('posts as p')
      .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
      .innerJoin('workspaces as w', 'w.id', 'p.workspace_id')
      .innerJoin('account_consents as c', (join) =>
        join.onRef('c.account_id', '=', 'a.id').onRef('c.user_id', '=', 'a.holder_user_id').on('c.kind', '=', 'auto_validate').on('c.revoked_at', 'is', null),
      )
      .select(['p.id', 'p.workspace_id', 'w.org_id'])
      .where('p.status', '=', 'a_valider')
      .where('p.scheduled_at', '>', now)
      .where('a.status', 'in', ['connected', 'expiring'])
      .where('a.publish_mode', '=', 'auto')
      .where(writtenAndUntouched)
      .forUpdate('p')
      .skipLocked()
      .execute();

    const validated: string[] = [];
    for (const post of posts) {
      const result = applyPostCommand({ status: 'a_valider', hasBlockingMarkers: false }, { type: 'autoValidate' }, { kind: 'system' }, now);
      if (!result.ok) continue;
      await trx.updateTable('posts').set({ status: result.status }).where('id', '=', post.id).execute();
      await trx
        .insertInto('post_status_history')
        .values({ workspace_id: post.workspace_id, post_id: post.id, from_status: 'a_valider', to_status: result.status, actor_kind: 'system', reason: result.change.reason, at: now })
        .execute();
      await trx
        .insertInto('audit_log')
        .values({ org_id: post.org_id, workspace_id: post.workspace_id, actor_kind: 'system', action: 'post.validation_automatique', entity: 'post', entity_id: post.id, at: now })
        .execute();
      validated.push(post.id);
    }
    return { validated };
  });
}

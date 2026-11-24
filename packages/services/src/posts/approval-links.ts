/**
 * Validation depuis l'e-mail (VAL-06, SEC-05, REC-14).
 *
 * - Un lien par post et par personne, à usage unique, valable jusqu'au créneau et au plus
 *   7 jours. Seule l'empreinte du jeton est stockée ; le jeton n'existe en clair que dans
 *   l'e-mail.
 * - Ouvrir le lien ne valide rien : la page montre le post et demande « Confirmer ». Les
 *   antivirus de messagerie qui ouvrent les liens ne déclenchent donc aucune validation.
 * - La validation se fait sous l'identité de la personne destinataire (droits et RLS) :
 *   si elle n'est plus titulaire ni déléguée, le lien échoue. Si le contenu a changé depuis
 *   l'affichage, rien n'est validé et le lien reste utilisable pour relire la nouvelle version.
 */
import { type DepartureInput, accountBlock, departureSentence } from '@posts-auto/core';
import { type Database, asSystem, asUser } from '@posts-auto/db';
import { loadAccess } from '../access.ts';
import { hashToken, newToken } from '../auth/auth.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { contentStamp } from './content-stamp.ts';
import { SAME_DECISION_WINDOW_MS, decidePost } from './post-actions.ts';
import { type PostMedia, mediaOfPost, workspaceBlocks } from './post-queries.ts';
import { type VisualReview, visualReviewOf } from './visual-review.ts';

export const APPROVAL_LINK_MAX_DAYS = 7;

/** Crée un lien « Valider » ; renvoie le jeton en clair, à ne mettre que dans l'e-mail. */
export async function createApprovalLink(db: Database, postId: string, userId: string, now: Date): Promise<string> {
  const token = newToken();
  await asSystem(db, async (trx) => {
    const post = await trx.selectFrom('posts').select(['workspace_id', 'scheduled_at']).where('id', '=', postId).executeTakeFirstOrThrow();
    const maxEnd = now.getTime() + APPROVAL_LINK_MAX_DAYS * 86_400_000;
    const expiresAt = new Date(Math.min(post.scheduled_at.getTime(), maxEnd));
    await trx
      .insertInto('approval_links')
      .values({ token_hash: hashToken(token), workspace_id: post.workspace_id, post_id: postId, user_id: userId, action: 'validate', expires_at: expiresAt, created_at: now })
      .execute();
  });
  return token;
}

export interface ApprovalPreview {
  readonly postId: string;
  readonly accountName: string;
  readonly accountKind: 'profile' | 'page';
  readonly body: string;
  /** Les visuels partent avec le post : ils se relisent avant de valider. */
  readonly media: readonly PostMedia[];
  /** PUB-07 : le premier commentaire part aussi : il se relit avant de valider. */
  readonly firstComment: string | null;
  /** Empreinte de ce qui est affiché, renvoyée avec la confirmation. */
  readonly contentStamp: string;
  readonly departure: string;
  readonly hasBlockingMarkers: boolean;
  /** Le post attend encore une décision (sinon le lien n'a plus d'objet). */
  readonly pending: boolean;
  /** L'image est à refaire ou à garder avant de valider. */
  readonly visualReview: VisualReview | null;
  /** Un nouveau visuel est en préparation : la décision attend qu'il soit prêt. */
  readonly visualPreparing: boolean;
}

/**
 * Lien valable. `forConfirm` le retrouve aussi après usage ou après l'échéance : `confirmApprovalLink`
 * reconnaît d'abord un double clic, puis contrôle elle-même l'échéance.
 */
async function loadLink(db: Database, token: string, now: Date, { forConfirm = false }: { readonly forConfirm?: boolean } = {}) {
  if (token.length < 20 || token.length > 100) return null;
  return asSystem(db, async (trx) => {
    const link = await trx
      .selectFrom('approval_links as l')
      .innerJoin('posts as p', 'p.id', 'l.post_id')
      .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
      .innerJoin('workspaces as w', 'w.id', 'p.workspace_id')
      .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
      .select([
        'l.token_hash',
        'l.post_id',
        'l.user_id',
        'l.expires_at',
        'l.used_at',
        'p.workspace_id',
        'p.account_id',
        'p.status',
        'p.scheduled_at',
        'p.original_scheduled_at',
        'p.reschedule_count',
        'p.current_version_id',
        'p.first_comment',
        'p.first_comment_has_markers',
        'p.decided_by',
        'p.decided_at',
        'a.display_name',
        'a.kind as account_kind',
        'a.status as account_status',
        'a.publish_mode',
        'w.timezone',
        'v.body',
        'v.has_blocking_markers',
      ])
      .where('l.token_hash', '=', hashToken(token))
      .where('l.action', '=', 'validate')
      .executeTakeFirst();
    if (link === undefined) return null;
    if (forConfirm) return link;
    if (link.used_at !== null || link.expires_at.getTime() <= now.getTime()) return null;
    return link;
  });
}

/** Le destinataire est-il toujours titulaire ou délégué ? Sinon le lien ne montre plus rien. */
async function stillDecides(db: Database, link: { readonly user_id: string; readonly workspace_id: string; readonly account_id: string }): Promise<boolean> {
  const access = await asUser(db, link.user_id, (trx) => loadAccess(trx, link.user_id, link.workspace_id, link.account_id));
  return access.relation !== 'none';
}

/** Page ouverte depuis l'e-mail : montre le post, ne consomme rien. */
export async function previewApprovalLink(db: Database, token: string, now: Date): Promise<ApprovalPreview | null> {
  const link = await loadLink(db, token, now);
  if (link === null || !(await stillDecides(db, link))) return null;
  const { media, blocks, preparing } = await asSystem(db, async (trx) => ({
    media: await mediaOfPost(trx, link.post_id),
    blocks: await workspaceBlocks(trx, [link.workspace_id], now),
    preparing: await trx.selectFrom('visual_tasks').select('post_id').where('post_id', '=', link.post_id).where('failed_at', 'is', null).executeTakeFirst(),
  }));
  const departure: DepartureInput = {
    status: link.status,
    scheduledAt: link.scheduled_at,
    originalScheduledAt: link.original_scheduled_at,
    rescheduleCount: link.reschedule_count,
    block: blocks.get(link.workspace_id) ?? accountBlock(link.account_status, link.publish_mode),
  };
  return {
    postId: link.post_id,
    accountName: link.display_name ?? 'Compte LinkedIn',
    accountKind: link.account_kind as 'profile' | 'page',
    body: link.body ?? '',
    media,
    firstComment: link.first_comment,
    contentStamp: contentStamp({ versionId: link.current_version_id, firstComment: link.first_comment, media }),
    departure: departureSentence(departure, now, link.timezone),
    hasBlockingMarkers: (link.has_blocking_markers ?? true) || link.first_comment_has_markers,
    pending: link.status === 'a_valider',
    visualReview: visualReviewOf(media, link.current_version_id),
    visualPreparing: preparing !== undefined,
  };
}

/** Image d'un post, pour la page ouverte depuis l'e-mail : seulement celles de ce post, tant que le lien vit. */
export async function approvalLinkMedia(db: Database, token: string, assetId: string, now: Date): Promise<{ storageKey: string; mime: string } | null> {
  const link = await loadLink(db, token, now);
  if (link === null || !(await stillDecides(db, link))) return null;
  const row = await asSystem(db, (trx) =>
    trx
      .selectFrom('post_media as pm')
      .innerJoin('media_assets as m', 'm.id', 'pm.asset_id')
      .select(['m.storage_key', 'm.mime'])
      .where('pm.post_id', '=', link.post_id)
      .where('pm.asset_id', '=', assetId)
      .executeTakeFirst(),
  );
  return row === undefined ? null : { storageKey: row.storage_key, mime: row.mime };
}

export type ApprovalOutcome =
  | { readonly ok: true; readonly departsNow: boolean; readonly scheduledAt: Date }
  | { readonly ok: false; readonly reason: 'lien_invalide' | 'deja_traite' | 'a_completer' | 'plus_autorise' | 'refuse' | 'contenu_change' | 'visuel_a_revoir'; readonly code?: string };

const useLink = (db: Database, tokenHash: string, now: Date) =>
  asSystem(db, (trx) => trx.updateTable('approval_links').set({ used_at: now }).where('token_hash', '=', tokenHash).where('used_at', 'is', null).execute());

/**
 * Clic sur « Confirmer la validation » : valide sous l'identité du destinataire, puis consomme
 * le lien. `shownStamp` est l'empreinte du contenu affiché. Un second clic sur une validation
 * qui vient d'aboutir réussit sans rien refaire, même si l'échéance du lien tombe entre les deux.
 * `keepVisual` : la personne a vu que l'image est à revoir et la garde telle quelle.
 */
export async function confirmApprovalLink(db: Database, token: string, now: Date, shownStamp?: string, options: { readonly keepVisual?: boolean } = {}): Promise<ApprovalOutcome> {
  const link = await loadLink(db, token, now, { forConfirm: true });
  if (link === null) return { ok: false, reason: 'lien_invalide' };
  const justValidated = (post: { readonly status: string; readonly decided_by: string | null; readonly decided_at: Date | null }) =>
    ['valide', 'en_publication', 'publie'].includes(post.status) &&
    post.decided_by === link.user_id &&
    post.decided_at !== null &&
    Math.abs(now.getTime() - post.decided_at.getTime()) <= SAME_DECISION_WINDOW_MS;
  // Échéance passée : seul un clic déjà en cours peut encore aboutir. Le verrou du post attend
  // sa fin, puis on relit ce qu'il a décidé.
  if (link.used_at === null && link.expires_at.getTime() <= now.getTime()) {
    const settled = await asSystem(db, (trx) => trx.selectFrom('posts').select(['status', 'decided_by', 'decided_at', 'scheduled_at']).where('id', '=', link.post_id).forUpdate().executeTakeFirst());
    return settled !== undefined && justValidated(settled)
      ? { ok: true, departsNow: settled.scheduled_at.getTime() <= now.getTime(), scheduledAt: settled.scheduled_at }
      : { ok: false, reason: 'lien_invalide' };
  }
  // Double clic : le premier envoi a validé, et le lien n'est peut-être pas encore consommé.
  const sameClick = justValidated(link);
  const alreadyDone: ApprovalOutcome = { ok: true, departsNow: link.scheduled_at.getTime() <= now.getTime(), scheduledAt: link.scheduled_at };
  if (link.used_at !== null) return sameClick ? alreadyDone : { ok: false, reason: 'lien_invalide' };
  if (link.status !== 'a_valider') {
    await useLink(db, link.token_hash, now);
    return sameClick ? alreadyDone : { ok: false, reason: 'deja_traite' };
  }
  // Passage à compléter : le lien reste valable pour valider une fois le texte terminé.
  if (link.has_blocking_markers !== false || link.first_comment_has_markers) return { ok: false, reason: 'a_completer' };

  try {
    const outcome = await decidePost(db, link.user_id, link.post_id, { type: 'validate', ...(shownStamp === undefined ? {} : { contentStamp: shownStamp }), ...(options.keepVisual === true && { keepVisual: true }) }, now);
    await asSystem(db, (trx) => trx.updateTable('approval_links').set({ used_at: now }).where('post_id', '=', link.post_id).where('used_at', 'is', null).execute());
    return { ok: true, departsNow: outcome.departsNow, scheduledAt: outcome.scheduledAt };
  } catch (error) {
    if (error instanceof RefusedError && error.code === 'contenu_change') return { ok: false, reason: 'contenu_change' };
    // L'image est à revoir : le lien reste utilisable, rien n'est validé.
    if (error instanceof RefusedError && (error.code === 'visuel_a_revoir' || error.code === 'visuel_en_preparation')) return { ok: false, reason: 'visuel_a_revoir' };
    await useLink(db, link.token_hash, now);
    if (error instanceof ForbiddenError || error instanceof NotFoundError) return { ok: false, reason: 'plus_autorise' };
    if (error instanceof RefusedError) return { ok: false, reason: 'refuse', code: error.code };
    throw error;
  }
}

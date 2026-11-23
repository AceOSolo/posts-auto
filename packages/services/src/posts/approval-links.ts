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
}

/** Lien valable ; `includeUsed` le retrouve aussi après usage, pour reconnaître un double clic. */
async function loadLink(db: Database, token: string, now: Date, { includeUsed = false }: { readonly includeUsed?: boolean } = {}) {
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
    if (link.used_at !== null && !includeUsed) return null;
    // Un lien déjà utilisé reste reconnu après l'échéance, le temps d'un double clic.
    if (link.used_at === null && link.expires_at.getTime() <= now.getTime()) return null;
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
  const { media, blocks } = await asSystem(db, async (trx) => ({
    media: await mediaOfPost(trx, link.post_id),
    blocks: await workspaceBlocks(trx, [link.workspace_id], now),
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
  | { readonly ok: false; readonly reason: 'lien_invalide' | 'deja_traite' | 'a_completer' | 'plus_autorise' | 'refuse' | 'contenu_change'; readonly code?: string };

const useLink = (db: Database, tokenHash: string, now: Date) =>
  asSystem(db, (trx) => trx.updateTable('approval_links').set({ used_at: now }).where('token_hash', '=', tokenHash).where('used_at', 'is', null).execute());

/**
 * Clic sur « Confirmer la validation » : valide sous l'identité du destinataire, puis consomme
 * le lien. `shownStamp` est l'empreinte du contenu affiché. Un second clic sur une validation
 * qui vient d'aboutir réussit sans rien refaire.
 */
export async function confirmApprovalLink(db: Database, token: string, now: Date, shownStamp?: string): Promise<ApprovalOutcome> {
  const link = await loadLink(db, token, now, { includeUsed: true });
  if (link === null) return { ok: false, reason: 'lien_invalide' };
  // Double clic : le premier envoi a validé, et le lien n'est peut-être pas encore consommé.
  const sameClick =
    ['valide', 'en_publication', 'publie'].includes(link.status) &&
    link.decided_by === link.user_id &&
    link.decided_at !== null &&
    Math.abs(now.getTime() - link.decided_at.getTime()) <= SAME_DECISION_WINDOW_MS;
  const alreadyDone: ApprovalOutcome = { ok: true, departsNow: link.scheduled_at.getTime() <= now.getTime(), scheduledAt: link.scheduled_at };
  if (link.used_at !== null) return sameClick ? alreadyDone : { ok: false, reason: 'lien_invalide' };
  if (link.status !== 'a_valider') {
    await useLink(db, link.token_hash, now);
    return sameClick ? alreadyDone : { ok: false, reason: 'deja_traite' };
  }
  // Passage à compléter : le lien reste valable pour valider une fois le texte terminé.
  if (link.has_blocking_markers !== false || link.first_comment_has_markers) return { ok: false, reason: 'a_completer' };

  try {
    const outcome = await decidePost(db, link.user_id, link.post_id, { type: 'validate', ...(shownStamp === undefined ? {} : { contentStamp: shownStamp }) }, now);
    await asSystem(db, (trx) => trx.updateTable('approval_links').set({ used_at: now }).where('post_id', '=', link.post_id).where('used_at', 'is', null).execute());
    return { ok: true, departsNow: outcome.departsNow, scheduledAt: outcome.scheduledAt };
  } catch (error) {
    if (error instanceof RefusedError && error.code === 'contenu_change') return { ok: false, reason: 'contenu_change' };
    await useLink(db, link.token_hash, now);
    if (error instanceof ForbiddenError || error instanceof NotFoundError) return { ok: false, reason: 'plus_autorise' };
    if (error instanceof RefusedError) return { ok: false, reason: 'refuse', code: error.code };
    throw error;
  }
}

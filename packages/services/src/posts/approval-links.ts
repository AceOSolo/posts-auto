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
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { sql } from 'kysely';
import { loadAccess } from '../access.ts';
import { hashToken, newToken } from '../auth/auth.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { contentStamp } from './content-stamp.ts';
import { SAME_DECISION_WINDOW_MS, decidePostInTransaction } from './post-actions.ts';
import { type PostMedia, type PostPoll, mediaOfPost, pollOf, workspaceBlocks } from './post-queries.ts';
import { type VisualReview, visualReviewOf } from './visual-review.ts';
import { type AgencyBrand, agencyBrandFor } from '../billing/white-label.ts';

export const APPROVAL_LINK_MAX_DAYS = 7;
/** Deux clics aussi proches sont le même geste : c'est l'heure du premier qui compte pour l'échéance. */
export const SAME_CLICK_WINDOW_MS = 2_000;
/** Un clic reçu après l'échéance laisse au clic parti juste avant le temps de s'inscrire. */
const LATE_CLICK_SETTLE_MS = 150;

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
  readonly accountAvatarUrl: string | null;
  readonly body: string;
  /** Les visuels partent avec le post : ils se relisent avant de valider. */
  readonly media: readonly PostMedia[];
  /** PUB-07 : le premier commentaire part aussi : il se relit avant de valider. */
  readonly firstComment: string | null;
  readonly poll: PostPoll | null;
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
  /** Sa préparation est suspendue faute d'IA : la personne peut garder l'image ou attendre. */
  readonly visualHeld: boolean;
  /** Le nouveau visuel n'a pas pu être préparé : la personne le redemande ou garde l'image. */
  readonly visualFailed: boolean;
}

/** Le lien et son post, lus dans la transaction de l'appelant. */
function readLink(trx: Tx, tokenHash: string) {
  return trx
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
      'l.click_started_at',
      'p.workspace_id',
      'p.account_id',
      'p.status',
      'p.scheduled_at',
      'p.original_scheduled_at',
      'p.reschedule_count',
      'p.current_version_id',
      'p.first_comment',
      'p.poll',
      'p.first_comment_has_markers',
      'p.decided_by',
      'p.decided_at',
      'a.display_name',
      'a.kind as account_kind',
      'a.avatar_url',
      'a.status as account_status',
      'a.publish_mode',
      'w.timezone',
      'v.body',
      'v.has_blocking_markers',
    ])
    .where('l.token_hash', '=', tokenHash)
    .where('l.action', '=', 'validate')
    .executeTakeFirst();
}

/** Lien encore valable, pour l'afficher. */
async function loadLink(db: Database, token: string, now: Date) {
  if (token.length < 20 || token.length > 100) return null;
  const link = await asSystem(db, (trx) => readLink(trx, hashToken(token)));
  if (link === undefined || link.used_at !== null || link.expires_at.getTime() <= now.getTime()) return null;
  return link;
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
  const { media, blocks, request } = await asSystem(db, async (trx) => ({
    media: await mediaOfPost(trx, link.post_id),
    blocks: await workspaceBlocks(trx, [link.workspace_id], now),
    request: await trx.selectFrom('visual_tasks').select(['failed_at', 'held_at']).where('post_id', '=', link.post_id).executeTakeFirst(),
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
    accountAvatarUrl: link.avatar_url,
    body: link.body ?? '',
    media,
    firstComment: link.first_comment,
    poll: pollOf(link.poll),
    contentStamp: contentStamp({ versionId: link.current_version_id, firstComment: link.first_comment, media, poll: link.poll }),
    departure: departureSentence(departure, now, link.timezone),
    hasBlockingMarkers: (link.has_blocking_markers ?? true) || link.first_comment_has_markers,
    pending: link.status === 'a_valider',
    visualReview: visualReviewOf(media, link.current_version_id),
    visualPreparing: request !== undefined && request.failed_at === null && request.held_at === null,
    visualHeld: request !== undefined && request.failed_at === null && request.held_at !== null,
    visualFailed: request !== undefined && request.failed_at !== null,
  };
}

/** M12 / ROL-03 : la page ouverte par un contact de client d'agence porte la marque de l'agence. */
export async function approvalLinkBrand(db: Database, token: string, now: Date): Promise<AgencyBrand | null> {
  const link = await loadLink(db, token, now);
  if (link === null) return null;
  return asSystem(db, (trx) => agencyBrandFor(trx, link.workspace_id, link.user_id));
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

const useLink = (trx: Tx, tokenHash: string, now: Date) => trx.updateTable('approval_links').set({ used_at: now }).where('token_hash', '=', tokenHash).where('used_at', 'is', null).execute();

/**
 * Inscrit le clic avant toute décision. Les clics d'une même rafale gardent l'heure du premier ;
 * un clic isolé, plus tard, repart de la sienne.
 */
function recordClick(db: Database, tokenHash: string, now: Date) {
  const windowStart = new Date(now.getTime() - SAME_CLICK_WINDOW_MS);
  return asSystem(db, (trx) =>
    trx
      .updateTable('approval_links')
      .set({ click_started_at: sql<Date>`case when click_started_at is null or click_started_at < ${windowStart} then ${now}::timestamptz else least(click_started_at, ${now}::timestamptz) end` })
      .where('token_hash', '=', tokenHash)
      .where('action', '=', 'validate')
      .returning(['post_id', 'expires_at', 'used_at'])
      .executeTakeFirst(),
  );
}

/**
 * Clic sur « Confirmer la validation » : valide sous l'identité du destinataire et consomme le lien
 * dans une seule transaction, sous le verrou du post. Tout est donc lu après un éventuel clic
 * concurrent, et une rafale reçoit une seule réponse : si un clic est refusé pour échéance, le lien
 * est consommé et aucun autre ne peut valider ; si l'un valide, les autres reçoivent le même succès.
 * `shownStamp` est l'empreinte du contenu affiché. `keepVisual` : la personne a vu que l'image est à
 * revoir et la garde telle quelle.
 */
export async function confirmApprovalLink(db: Database, token: string, now: Date, shownStamp?: string, options: { readonly keepVisual?: boolean } = {}): Promise<ApprovalOutcome> {
  if (token.length < 20 || token.length > 100) return { ok: false, reason: 'lien_invalide' };
  const tokenHash = hashToken(token);
  const click = await recordClick(db, tokenHash, now);
  if (click === undefined) return { ok: false, reason: 'lien_invalide' };
  if (click.used_at === null && click.expires_at.getTime() <= now.getTime()) await new Promise((resolve) => setTimeout(resolve, LATE_CLICK_SETTLE_MS));

  return db.transaction().execute(async (trx): Promise<ApprovalOutcome> => {
    await sql`set local role app_worker`.execute(trx);
    await trx.selectFrom('posts').select('id').where('id', '=', click.post_id).forUpdate().execute();
    const link = await readLink(trx, tokenHash);
    if (link === undefined) return { ok: false, reason: 'lien_invalide' };

    const justValidated =
      ['valide', 'en_publication', 'publie'].includes(link.status) &&
      link.decided_by === link.user_id &&
      link.decided_at !== null &&
      Math.abs(now.getTime() - link.decided_at.getTime()) <= SAME_DECISION_WINDOW_MS;
    if (justValidated) {
      await useLink(trx, tokenHash, now);
      return { ok: true, departsNow: link.scheduled_at.getTime() <= now.getTime(), scheduledAt: link.scheduled_at };
    }
    if (link.used_at !== null) return { ok: false, reason: 'lien_invalide' };

    // L'échéance se juge à l'heure du premier clic de la rafale.
    const firstClick = link.click_started_at;
    const clickedInTime = firstClick !== null && firstClick.getTime() < link.expires_at.getTime() && now.getTime() - firstClick.getTime() <= SAME_CLICK_WINDOW_MS;
    if (link.expires_at.getTime() <= now.getTime() && !clickedInTime) {
      await useLink(trx, tokenHash, now);
      return { ok: false, reason: 'lien_invalide' };
    }
    if (link.status !== 'a_valider') {
      await useLink(trx, tokenHash, now);
      return { ok: false, reason: 'deja_traite' };
    }
    // Passage à compléter : le lien reste valable pour valider une fois le texte terminé.
    if (link.has_blocking_markers !== false || link.first_comment_has_markers) return { ok: false, reason: 'a_completer' };

    // Un refus annule tout ce que la décision a écrit, et rend aussi le rôle du système.
    await sql`savepoint approval_decision`.execute(trx);
    try {
      await sql`select set_config('app.user_id', ${link.user_id}, true)`.execute(trx);
      await sql`set local role app_web`.execute(trx);
      const decision = { type: 'validate', ...(shownStamp === undefined ? {} : { contentStamp: shownStamp }), ...(options.keepVisual === true && { keepVisual: true }) } as const;
      const outcome = await decidePostInTransaction(trx, link.user_id, link.post_id, decision, now);
      await sql`set local role app_worker`.execute(trx);
      await trx.updateTable('approval_links').set({ used_at: now }).where('post_id', '=', link.post_id).where('used_at', 'is', null).execute();
      return { ok: true, departsNow: outcome.departsNow, scheduledAt: outcome.scheduledAt };
    } catch (error) {
      await sql`rollback to savepoint approval_decision`.execute(trx);
      if (error instanceof RefusedError && error.code === 'contenu_change') return { ok: false, reason: 'contenu_change' };
      // L'image est à revoir : le lien reste utilisable, rien n'est validé.
      if (error instanceof RefusedError && (error.code === 'visuel_a_revoir' || error.code === 'visuel_en_preparation')) return { ok: false, reason: 'visuel_a_revoir' };
      if (error instanceof ForbiddenError || error instanceof NotFoundError) {
        await useLink(trx, tokenHash, now);
        return { ok: false, reason: 'plus_autorise' };
      }
      if (error instanceof RefusedError) {
        await useLink(trx, tokenHash, now);
        return { ok: false, reason: 'refuse', code: error.code };
      }
      throw error;
    }
  });
}

/**
 * Lectures pour l'interface : « Mes posts » (VAL-01), détail d'un post (VAL-02, VAL-09),
 * vue équipe de la semaine (VAL-07). Toujours sous l'identité de la personne (RLS).
 */
import {
  type PostCommandType,
  type PostStatus,
  type PublicationBlock,
  accountBlock,
  addMinutes,
  availableCommands,
  departureSentence,
  findBlockingMarkers,
  hasBlockingMarkers,
  type MarkerSpan,
  mayOverrideValidation,
  readableReason,
} from '@posts-auto/core';
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { sql } from 'kysely';
import { canEditPost, canReschedulePost, loadAccess } from '../access.ts';
import { workspaceNotSuspended } from '../admin/suspension.ts';
import { workspaceNotBlockedByPayment } from '../billing/allowance.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import type { VisualTaskState } from '../visuals/visual-requests.ts';
import { assertContentUnchanged, contentStamp } from './content-stamp.ts';
import { normalizeLinkedInPostUrl } from './linkedin-url.ts';
import { reworkHasStarted } from './post-actions.ts';
import { editablePost } from './post-media.ts';
import { reworkNotice } from './rework-notice.ts';
import { uncertainOrderRecipient } from './uncertain-order.ts';
import { type VisualReview, visualReviewOf } from './visual-review.ts';

export interface PostMedia {
  readonly assetId: string;
  readonly position: number;
  readonly altText: string | null;
  /** VIS-12 : image générée par IA, ou visuel qui en contient une. */
  readonly aiGenerated: boolean;
  readonly kind: 'upload' | 'generated' | 'rendered' | 'canva_export';
  /** VIS-10 : carrousel PDF plutôt qu'une image. */
  readonly isDocument: boolean;
  /** M4 : vidéo MP4 fournie par le client. */
  readonly isVideo: boolean;
  /** Visuel rendu à partir d'un modèle : ce qu'il faut savoir pour le relire (VIS-11, VIS-13). */
  readonly visual: VisualInfo | null;
  /** Version du texte dont l'image est tirée. */
  readonly textVersionId: string | null;
  /** Version du texte pour laquelle une personne qui décide a gardé l'image. */
  readonly keptVersionId: string | null;
}

export interface VisualInfo {
  /** D'où vient la photo du visuel ; null pour un visuel texte. */
  readonly photo: 'generated' | 'library' | 'kept' | 'avatar' | null;
  /** Problèmes de lisibilité relevés au rendu. */
  readonly issues: readonly string[];
  /** Remarques de préparation (budget atteint, générateur indisponible…). */
  readonly notes: readonly string[];
  readonly instruction: string | null;
}

const ISSUE_LABELS: Record<string, (zone: string) => string> = {
  text_truncated: (zone) => `Texte trop long, coupé (zone « ${zone} »)`,
  low_contrast: (zone) => `Contraste faible (zone « ${zone} »)`,
  empty_zone: (zone) => `Zone « ${zone} » restée vide`,
};

function visualInfo(content: unknown): VisualInfo {
  const c = (content ?? {}) as Record<string, unknown>;
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
  const issues = Array.isArray(c['issues']) ? (c['issues'] as { code?: unknown; zone?: unknown }[]) : [];
  return {
    photo: c['photo'] === 'generated' || c['photo'] === 'library' || c['photo'] === 'kept' || c['photo'] === 'avatar' ? c['photo'] : null,
    issues: issues.map((i) => ISSUE_LABELS[String(i.code)]?.(String(i.zone)) ?? String(i.code)),
    notes: strings(c['notes']),
    instruction: typeof c['instruction'] === 'string' ? c['instruction'] : null,
  };
}

/** M4 : sondage du post (question, 2 à 4 réponses, durée). */
export interface PostPoll {
  readonly question: string;
  readonly options: readonly string[];
  readonly duration: 'ONE_DAY' | 'THREE_DAYS' | 'SEVEN_DAYS' | 'FOURTEEN_DAYS';
}

export function pollOf(value: unknown): PostPoll | null {
  if (value === null || typeof value !== 'object') return null;
  const poll = value as Partial<PostPoll>;
  if (typeof poll.question !== 'string' || !Array.isArray(poll.options) || typeof poll.duration !== 'string') return null;
  return { question: poll.question, options: poll.options.map(String), duration: poll.duration };
}

export interface PostCard {
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly accountId: string;
  readonly accountName: string;
  readonly accountKind: 'profile' | 'page';
  /** Photo du compte, reprise de LinkedIn et renouvelée chaque jour ; null : initiales. */
  readonly accountAvatarUrl: string | null;
  readonly status: PostStatus;
  readonly scheduledAt: Date;
  readonly timeZone: string;
  readonly body: string;
  /** Un marqueur reste dans le texte ou dans le premier commentaire : le post ne peut pas partir. */
  readonly hasBlockingMarkers: boolean;
  /** Le marqueur est dans le premier commentaire : c'est là qu'il faut le compléter. */
  readonly firstCommentHasMarkers: boolean;
  /** VAL-04 : « Part demain à 12h ». */
  readonly departure: string;
  readonly media: readonly PostMedia[];
  /** La personne est titulaire ou déléguée sur le compte. */
  readonly isMine: boolean;
  readonly lastError: string | null;
  /** PUB-07 : le commentaire part avec le post ; il se relit avant de valider. */
  readonly firstComment: string | null;
  readonly poll: PostPoll | null;
  /** Empreinte du contenu affiché, renvoyée avec la validation. */
  readonly contentStamp: string;
  /** Ce qui retient le post (compte, espace, abonnement), s'il y a lieu. */
  readonly publicationBlock: PublicationBlock | null;
  /** L'image est à refaire ou à garder avant de valider ; null : rien à revoir. */
  readonly visualReview: VisualReview | null;
  /** Un nouveau visuel est demandé : en préparation, suspendu faute d'IA, ou en échec. L'image actuelle est écartée. */
  readonly visualRequest: 'pending' | 'held' | 'failed' | null;
}

/** Statuts montrés dans « Mes posts » : ce qui attend une décision ou va partir. */
const ACTIVE_STATUSES: readonly PostStatus[] = ['a_valider', 'valide', 'modif', 'refuse', 'en_publication', 'erreur'];

async function mediaOf(trx: Tx, postIds: readonly string[]): Promise<Map<string, PostMedia[]>> {
  const map = new Map<string, PostMedia[]>();
  if (postIds.length === 0) return map;
  const rows = await trx
    .selectFrom('post_media as pm')
    .innerJoin('media_assets as m', 'm.id', 'pm.asset_id')
    .select(['pm.post_id', 'pm.asset_id', 'pm.position', 'pm.alt_text', 'pm.visual_text_version_id', 'pm.visual_kept_version_id', 'm.ai_generated', 'm.kind', 'm.render_content', 'm.mime'])
    .where('pm.post_id', 'in', postIds)
    .orderBy('pm.position')
    .execute();
  for (const row of rows) {
    const list = map.get(row.post_id) ?? [];
    list.push({
      assetId: row.asset_id,
      position: row.position,
      altText: row.alt_text,
      aiGenerated: row.ai_generated,
      kind: row.kind as PostMedia['kind'],
      isDocument: row.mime === 'application/pdf',
      isVideo: row.mime === 'video/mp4',
      visual: row.kind === 'rendered' && row.mime !== 'application/pdf' ? visualInfo(row.render_content) : null,
      textVersionId: row.visual_text_version_id,
      keptVersionId: row.visual_kept_version_id,
    });
    map.set(row.post_id, list);
  }
  return map;
}

/** Médias d'un post pour la page de validation par e-mail (VAL-06), une fois le lien contrôlé. */
export async function mediaOfPost(trx: Tx, postId: string): Promise<readonly PostMedia[]> {
  return (await mediaOf(trx, [postId])).get(postId) ?? [];
}

function baseQuery(trx: Tx) {
  return trx
    .selectFrom('posts as p')
    .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
    .innerJoin('workspaces as w', 'w.id', 'p.workspace_id')
    .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
    .select([
      'p.id',
      'p.workspace_id',
      'w.name as workspace_name',
      'w.timezone',
      'p.account_id',
      'a.display_name',
      'a.kind as account_kind',
      'a.avatar_url',
      'a.holder_user_id',
      'a.status as account_status',
      'a.publish_mode',
      'p.status',
      'p.scheduled_at',
      'p.original_scheduled_at',
      'p.reschedule_count',
      'p.published_at',
      'p.published_manually',
      'p.publish_lease_until',
      'p.publish_resume_until',
      'p.next_publish_attempt_at',
      'p.current_version_id',
      'p.first_comment',
      'p.first_comment_has_markers',
      'p.poll',
      'p.last_error',
      'p.rework_attempts',
      'p.rework_retry_at',
      'v.body',
      'v.has_blocking_markers',
      sql<'pending' | 'held' | 'failed' | null>`(select case when t.failed_at is not null then 'failed' when t.held_at is not null then 'held' else 'pending' end from visual_tasks t where t.post_id = p.id)`.as('visual_request'),
    ]);
}

type BaseRow = Awaited<ReturnType<ReturnType<typeof baseQuery>['execute']>>[number];

/**
 * Ce qui retient la publication au niveau de l'espace ou de l'organisation. Même règle que la
 * file de publication : `workspaceNotSuspended` et `workspaceNotBlockedByPayment`.
 */
export async function workspaceBlocks(trx: Tx, workspaceIds: readonly string[], now: Date): Promise<Map<string, PublicationBlock | null>> {
  const blocks = new Map<string, PublicationBlock | null>();
  const ids = [...new Set(workspaceIds)];
  if (ids.length === 0) return blocks;
  const rows = await trx
    .selectFrom('workspaces as w')
    .select([
      'w.id',
      'w.status',
      sql<boolean>`${workspaceNotSuspended('w.id')}`.as('not_suspended'),
      sql<boolean>`${workspaceNotBlockedByPayment('w.id', now)}`.as('payment_ok'),
    ])
    .where('w.id', 'in', ids)
    .execute();
  for (const row of rows) {
    blocks.set(row.id, !row.not_suspended ? 'service_suspendu' : !row.payment_ok ? 'paiement' : row.status !== 'active' ? 'espace_en_pause' : null);
  }
  return blocks;
}

export interface PublicationSuspension {
  readonly orgId: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly cause: 'paiement' | 'service_suspendu';
  /** Le propriétaire peut régler ; les autres doivent le prévenir. */
  readonly canPay: boolean;
}

/** FAC-06 : organisations de la personne dont plus rien ne part, pour le bandeau de toutes les pages. */
export async function publicationSuspensions(db: Database, userId: string, now: Date): Promise<PublicationSuspension[]> {
  return asUser(db, userId, async (trx) => {
    const workspaces = await trx.selectFrom('workspaces').select(['id', 'org_id', 'name']).orderBy('name').execute();
    const blocks = await workspaceBlocks(trx, workspaces.map((workspace) => workspace.id), now);
    const owned = await trx.selectFrom('org_members').select('org_id').where('user_id', '=', userId).where('role', '=', 'owner').execute();
    const ownedOrgs = new Set(owned.map((row) => row.org_id));
    const byOrg = new Map<string, PublicationSuspension>();
    for (const workspace of workspaces) {
      const cause = blocks.get(workspace.id);
      if ((cause !== 'paiement' && cause !== 'service_suspendu') || byOrg.has(workspace.org_id)) continue;
      byOrg.set(workspace.org_id, { orgId: workspace.org_id, workspaceId: workspace.id, workspaceName: workspace.name, cause, canPay: ownedOrgs.has(workspace.org_id) });
    }
    return [...byOrg.values()];
  });
}

function toCard(row: BaseRow, media: PostMedia[], isMine: boolean, now: Date, blocks: ReadonlyMap<string, PublicationBlock | null>): PostCard {
  // Un envoi déjà en cours va jusqu'au bout : le blocage ne vaut que pour ce qui reste à partir.
  const sending = row.status === 'en_publication' && row.publish_lease_until !== null && row.publish_lease_until.getTime() > now.getTime();
  const publicationBlock = sending ? null : (blocks.get(row.workspace_id) ?? accountBlock(row.account_status, row.publish_mode));
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    accountId: row.account_id,
    accountName: row.display_name ?? 'Compte LinkedIn',
    accountKind: row.account_kind as 'profile' | 'page',
    accountAvatarUrl: row.avatar_url,
    status: row.status,
    scheduledAt: row.scheduled_at,
    timeZone: row.timezone,
    body: row.body ?? '',
    hasBlockingMarkers: (row.has_blocking_markers ?? false) || row.first_comment_has_markers,
    firstCommentHasMarkers: row.first_comment_has_markers,
    departure: departureSentence(
      {
        status: row.status,
        scheduledAt: row.scheduled_at,
        originalScheduledAt: row.original_scheduled_at,
        rescheduleCount: row.reschedule_count,
        publishedAt: row.published_at,
        block: publicationBlock,
        nextAttemptAt: row.status === 'erreur' && row.publish_resume_until !== null ? row.next_publish_attempt_at : null,
        manual: row.published_manually,
      },
      now,
      row.timezone,
    ),
    media,
    isMine,
    // Un post revenu en validation n'est plus en échec : l'ancienne erreur ne s'affiche plus.
    lastError:
      row.status === 'a_valider'
        ? null
        : row.status === 'modif' || row.status === 'refuse'
          ? reworkNotice({ lastError: row.last_error, attempts: row.rework_attempts, retryAt: row.rework_retry_at })
          : row.last_error,
    firstComment: row.first_comment,
    poll: pollOf(row.poll),
    contentStamp: contentStamp({ versionId: row.current_version_id, firstComment: row.first_comment, media, poll: row.poll }),
    publicationBlock,
    visualReview: visualReviewOf(media, row.current_version_id),
    visualRequest: row.visual_request,
  };
}

/** Les posts récents ou à venir des comptes dont la personne est titulaire ou déléguée. */
function myPostsQuery(trx: Tx, userId: string, now: Date) {
  return baseQuery(trx)
    .where('p.scheduled_at', '>=', addMinutes(now, -7 * 24 * 60))
    .where((eb) =>
      eb.or([
        eb('a.holder_user_id', '=', userId),
        eb.exists(
          eb.selectFrom('account_delegates as d').select('d.user_id').whereRef('d.account_id', '=', 'p.account_id').where('d.user_id', '=', userId),
        ),
      ]),
    );
}

/** VAL-01 : les posts des comptes dont la personne est titulaire ou déléguée, par heure de départ. */
export async function listMyPosts(db: Database, userId: string, now: Date): Promise<PostCard[]> {
  return asUser(db, userId, async (trx) => {
    const rows = await myPostsQuery(trx, userId, now).where('p.status', 'in', ACTIVE_STATUSES).orderBy('p.scheduled_at').execute();
    const media = await mediaOf(trx, rows.map((row) => row.id));
    const blocks = await workspaceBlocks(trx, rows.map((row) => row.workspace_id), now);
    return rows.map((row) => toCard(row, media.get(row.id) ?? [], true, now, blocks));
  });
}

export interface PublishedPost extends PostCard {
  readonly publishedAt: Date | null;
  /** Lien du post sur LinkedIn, quand il est connu. */
  readonly url: string | null;
}

/** Combien de posts publiés « Mes posts » garde sous la main. */
export const RECENT_PUBLISHED_POSTS = 10;

/** Les derniers posts publiés sur les comptes de la personne, du plus récent au plus ancien. */
export async function listMyPublishedPosts(db: Database, userId: string, now: Date): Promise<PublishedPost[]> {
  return asUser(db, userId, async (trx) => {
    const rows = await baseQuery(trx)
      .select('p.external_post_url')
      .where('p.status', '=', 'publie')
      .where((eb) =>
        eb.or([
          eb('a.holder_user_id', '=', userId),
          eb.exists(eb.selectFrom('account_delegates as d').select('d.user_id').whereRef('d.account_id', '=', 'p.account_id').where('d.user_id', '=', userId)),
        ]),
      )
      .orderBy('p.published_at', (ob) => ob.desc().nullsLast())
      .limit(RECENT_PUBLISHED_POSTS)
      .execute();
    const media = await mediaOf(trx, rows.map((row) => row.id));
    const blocks = await workspaceBlocks(trx, rows.map((row) => row.workspace_id), now);
    return rows.map((row) => ({ ...toCard(row, media.get(row.id) ?? [], true, now, blocks), publishedAt: row.published_at, url: row.external_post_url }));
  });
}

/** Le nombre de posts qui attendent la décision de la personne, affiché sur « Valider » dans le menu. */
export async function countPostsToValidate(db: Database, userId: string, now: Date): Promise<number> {
  return asUser(db, userId, async (trx) => {
    const { total } = await trx
      .selectFrom(myPostsQuery(trx, userId, now).where('p.status', '=', 'a_valider').as('mine'))
      .select((eb) => eb.fn.countAll<string>().as('total'))
      .executeTakeFirstOrThrow();
    return Number(total);
  });
}

export interface PostVersion {
  readonly revision: number;
  readonly body: string;
  readonly authorKind: 'ai' | 'user';
  readonly authorName: string | null;
  readonly createdAt: Date;
}

export interface PostEvent {
  readonly at: Date;
  readonly fromStatus: PostStatus | null;
  readonly toStatus: PostStatus;
  readonly actorName: string | null;
  readonly reason: string | null;
}

/** GEN-06 : d'où vient le post, affiché avec lui. */
export interface PostOriginInfo {
  readonly label: string;
  readonly detail: string | null;
  readonly href: string | null;
  /** Le texte a été rédigé par l'IA (GEN-12). */
  readonly aiWritten: boolean;
  /** 1 : premier post ; 2, 3… : reprises (GEN-07). */
  readonly versionNo: number;
}

export interface PostDetail extends PostCard {
  readonly origin: PostOriginInfo;
  /** Marqueurs [À COMPLÉTER] / [À VÉRIFIER] à surligner (VAL-03). */
  readonly markers: readonly MarkerSpan[];
  readonly versions: readonly PostVersion[];
  /** VAL-09 : décisions, replanifications, reprises. */
  readonly history: readonly PostEvent[];
  readonly actions: {
    readonly commands: readonly PostCommandType[];
    readonly canEdit: boolean;
    readonly canReschedule: boolean;
    /** VIS-13 : refaire (ou ajouter) le visuel. */
    readonly canRedoVisual: boolean;
  };
  readonly url: string | null;
  /** PUB-09 : envoyé par e-mail pour publication manuelle ; le lien peut être ajouté ensuite. */
  readonly publishedManually: boolean;
  /** PUB-03 : issue incertaine, déclaré en ligne par une personne après vérification. */
  readonly publishedDeclared: boolean;
  readonly canSetManualUrl: boolean;
  /** PUB-03 : LinkedIn n'a pas confirmé l'envoi : le post est peut-être déjà en ligne. */
  readonly uncertain: boolean;
  /** Q1-02 : issue incertaine d'un ordre manuel : la personne qui l'a reçu, seule à décider d'un renvoi. */
  readonly uncertainRecipient: { readonly name: string; readonly isMe: boolean } | null;
  /** Qui a validé ce post, tant qu'il est validé ou en cours d'envoi. */
  readonly validatedBy: string | null;
  /** La personne peut rétablir elle-même la connexion de ce compte (son profil). */
  readonly canReconnectProfile: boolean;
  /** PUB-07 : ce qu'est devenu le premier commentaire à la publication. */
  readonly firstCommentStatus: 'posted' | 'failed' | 'skipped' | null;
  readonly firstCommentError: string | null;
  /** VIS-13 : visuel demandé, en préparation ou en échec. */
  readonly visualTask: VisualTaskState | null;
  /** Le refus peut encore être annulé : la reprise n'a pas commencé. */
  readonly canUndoRefusal: boolean;
  /** X2-06 : à valider par d'autres personnes, nommées ici ; null si la personne décide elle-même. */
  readonly waitingFor: readonly string[] | null;
  /** M10 : ce post relaie un post de la page ; le texte affiché est le commentaire du relais. */
  readonly reshareOf: { readonly pageName: string; readonly excerpt: string; readonly url: string | null } | null;
}

/**
 * X2-06 : les personnes qui décident d'un compte, titulaire et délégués hors lecteurs. Lu en
 * contexte système : le propriétaire titulaire n'est pas forcément visible d'un collaborateur.
 * L'appelant a déjà vérifié son accès à l'espace.
 */
export async function accountDeciderNames(db: Database, accountIds: readonly string[]): Promise<Map<string, { readonly id: string; readonly name: string }[]>> {
  const result = new Map<string, { id: string; name: string }[]>(accountIds.map((id) => [id, []]));
  if (accountIds.length === 0) return result;
  await asSystem(db, async (trx) => {
    const holders = await trx.selectFrom('social_accounts as a').innerJoin('users as u', 'u.id', 'a.holder_user_id').select(['a.id as account_id', 'u.id', 'u.full_name', 'u.email']).where('a.id', 'in', [...accountIds]).execute();
    const delegates = await trx
      .selectFrom('account_delegates as d')
      .innerJoin('users as u', 'u.id', 'd.user_id')
      .innerJoin('workspace_members as m', (join) => join.onRef('m.user_id', '=', 'd.user_id').onRef('m.workspace_id', '=', 'd.workspace_id'))
      .select(['d.account_id', 'u.id', 'u.full_name', 'u.email'])
      .where('d.account_id', 'in', [...accountIds])
      .where('m.role', '<>', 'viewer')
      .execute();
    for (const person of [...holders, ...delegates]) {
      const list = result.get(person.account_id);
      if (list !== undefined && !list.some((known) => known.id === person.id)) list.push({ id: person.id, name: person.full_name ?? person.email });
    }
  });
  return result;
}

export async function getPostDetail(db: Database, userId: string, postId: string, now: Date): Promise<PostDetail> {
  const read = await readPostDetail(db, userId, postId, now);
  // Lu en contexte système, après la vérification d'accès : le destinataire peut être hors de vue.
  const recipient = read.uncertain ? await uncertainOrderRecipient(db, postId) : null;
  // M10 : le post de la page relayé, que le titulaire d'un profil ne voit pas forcément.
  const reshareOf = await asSystem(db, async (trx) => {
    const parent = await trx
      .selectFrom('posts as child')
      .innerJoin('posts as p', 'p.id', 'child.reshare_of_post_id')
      .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
      .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
      .select(['a.display_name', 'v.body', 'p.external_post_url'])
      .where('child.id', '=', postId)
      .executeTakeFirst();
    if (parent === undefined) return null;
    const text = (parent.body ?? '').replace(/\s+/g, ' ').trim();
    return { pageName: parent.display_name ?? 'la page', excerpt: text.length > 280 ? `${text.slice(0, 280)}…` : text, url: parent.external_post_url };
  });
  const detail = { ...read, reshareOf, uncertainRecipient: recipient === null ? null : { name: recipient.name, isMe: recipient.userId === userId } };
  if (detail.waitingFor === null) return detail;
  const people = (await accountDeciderNames(db, [detail.accountId])).get(detail.accountId) ?? [];
  return { ...detail, waitingFor: people.map((person) => person.name) };
}

async function readPostDetail(db: Database, userId: string, postId: string, now: Date): Promise<Omit<PostDetail, 'uncertainRecipient' | 'reshareOf'>> {
  return asUser(db, userId, async (trx) => {
    const row = await baseQuery(trx)
      .leftJoin('users as decider', 'decider.id', 'p.decided_by')
      .select(['p.external_post_url', 'p.published_declared', 'p.first_comment_status', 'p.first_comment_error', 'p.decided_by', 'decider.full_name as decided_by_name'])
      .where('p.id', '=', postId)
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundError('Post');
    const access = await loadAccess(trx, userId, row.workspace_id, row.account_id);
    const media = await mediaOf(trx, [row.id]);
    const blocks = await workspaceBlocks(trx, [row.workspace_id], now);
    const lastAttempt = await trx.selectFrom('publish_attempts').select('outcome').where('post_id', '=', postId).orderBy('attempt', 'desc').limit(1).executeTakeFirst();
    const versions = await trx
      .selectFrom('post_versions as v')
      .leftJoin('users as u', 'u.id', 'v.author_user_id')
      .select(['v.revision', 'v.body', 'v.author_kind', 'u.full_name', 'v.created_at'])
      .where('v.post_id', '=', postId)
      .orderBy('v.revision', 'desc')
      .execute();
    const history = await trx
      .selectFrom('post_status_history as h')
      .leftJoin('users as u', 'u.id', 'h.actor_user_id')
      .select(['h.at', 'h.from_status', 'h.to_status', 'u.full_name', 'h.reason'])
      .where('h.post_id', '=', postId)
      .orderBy('h.id', 'desc')
      .execute();

    const card = toCard(row, media.get(row.id) ?? [], access.relation !== 'none', now, blocks);
    const editableStatuses: readonly PostStatus[] = ['brouillon', 'a_valider', 'modif', 'valide', 'erreur'];
    const visualStatuses: readonly PostStatus[] = ['brouillon', 'a_valider', 'modif', 'valide'];
    const task = await trx
      .selectFrom('visual_tasks')
      .select(['instruction', 'photo_mode', 'failed_at', 'held_at', 'error', 'created_at'])
      .where('post_id', '=', postId)
      .executeTakeFirst();
    const canUndoRefusal = row.status === 'refuse' && mayOverrideValidation(access.relation, userId, row.decided_by) && !(await reworkHasStarted(trx, postId, now));
    return {
      ...card,
      origin: await originOf(trx, postId, versions.some((v) => v.author_kind === 'ai')),
      markers: findBlockingMarkers(card.body),
      versions: versions.map((v) => ({
        revision: v.revision,
        body: v.body,
        authorKind: v.author_kind as 'ai' | 'user',
        authorName: v.full_name,
        createdAt: v.created_at,
      })),
      history: history.map((h) => ({ at: h.at, fromStatus: h.from_status, toStatus: h.to_status, actorName: h.full_name, reason: readableReason(h.reason) })),
      actions: {
        commands: availableCommands({ status: card.status, hasBlockingMarkers: card.hasBlockingMarkers }, access.actor),
        canEdit: canEditPost(access) && editableStatuses.includes(card.status),
        canReschedule: canReschedulePost(access) && (card.status === 'a_valider' || card.status === 'valide'),
        canRedoVisual: canEditPost(access) && visualStatuses.includes(card.status),
      },
      url: row.external_post_url,
      publishedManually: row.published_manually,
      publishedDeclared: row.published_declared,
      uncertain: row.status === 'erreur' && lastAttempt?.outcome === 'unknown',
      validatedBy: row.status === 'valide' || row.status === 'en_publication' ? row.decided_by_name : null,
      canReconnectProfile: access.relation === 'holder' && row.account_kind === 'profile',
      firstCommentStatus: row.first_comment_status as 'posted' | 'failed' | 'skipped' | null,
      firstCommentError: row.first_comment_error,
      canUndoRefusal,
      waitingFor: row.status === 'a_valider' && access.relation === 'none' ? [] : null,
      canSetManualUrl: row.status === 'publie' && row.published_manually && (access.relation === 'holder' || access.actor.kind === 'user' && access.actor.isWorkspaceManager),
      visualTask:
        task === undefined
          ? null
          : {
              status: task.failed_at !== null ? 'failed' : task.held_at !== null ? 'held' : 'pending',
              instruction: task.instruction,
              photoMode: task.photo_mode as VisualTaskState['photoMode'],
              error: task.error,
              requestedAt: task.created_at,
            },
    };
  });
}

/** GEN-06 : origine affichée (planning, idée, événement, demande, IA…), avec un lien vers la source. */
async function originOf(trx: Tx, postId: string, aiWritten: boolean): Promise<PostOriginInfo> {
  const p = await trx
    .selectFrom('posts as p')
    .leftJoin('planning_cells as c', 'c.id', 'p.planning_cell_id')
    .leftJoin('ideas as i', 'i.id', 'p.idea_id')
    .leftJoin('events as e', 'e.id', 'p.event_id')
    .leftJoin('post_requests as r', 'r.id', 'p.request_id')
    .leftJoin('users as ru', 'ru.id', 'r.created_by')
    .select([
      'p.workspace_id',
      'p.origin',
      'p.version_no',
      'p.source_note',
      'p.planning_cell_id',
      'p.subject_id',
      'c.content as cell_content',
      'c.week_start as cell_week',
      'c.account_id as cell_account',
      'i.title as idea_title',
      'e.title as event_title',
      'ru.full_name as requester',
    ])
    .where('p.id', '=', postId)
    .executeTakeFirstOrThrow();
  const ws = encodeURIComponent(p.workspace_id);
  const base = { aiWritten, versionNo: p.version_no };
  switch (p.origin) {
    case 'planning':
      if (p.planning_cell_id !== null && p.cell_week !== null) {
        return {
          ...base,
          label: 'Planning',
          detail: p.cell_content,
          href: p.cell_account ? `/planning/${ws}/case?ligne=${encodeURIComponent(`compte:${p.cell_account}`)}&semaine=${p.cell_week}` : `/planning/${ws}`,
        };
      }
      return { ...base, label: p.subject_id !== null ? 'Banque de sujets' : 'Planning', detail: p.source_note, href: p.subject_id !== null ? `/planning/${ws}/banque` : null };
    case 'event':
      return { ...base, label: 'Événement', detail: p.event_title ?? p.source_note, href: `/planning/${ws}/evenements` };
    case 'team_idea':
      return { ...base, label: 'Idée de l’équipe', detail: p.idea_title ?? p.source_note, href: `/idees/${ws}?vue=utilisees` };
    case 'ai_reserve':
      return { ...base, label: 'Réserve de l’IA', detail: p.idea_title ?? p.source_note, href: null };
    case 'ai_idea':
      return { ...base, label: 'Idée de l’IA', detail: p.source_note, href: null };
    case 'request':
      return { ...base, label: 'Demande ponctuelle', detail: p.requester ? `de ${p.requester}` : p.source_note, href: `/demandes/${ws}?toutes=1` };
    default:
      return { ...base, label: 'Source externe', detail: p.source_note, href: null };
  }
}

export interface TeamWeekAccount {
  readonly accountId: string;
  readonly accountName: string;
  readonly holderName: string | null;
  readonly posts: readonly PostCard[];
}

/** VAL-07 : tous les posts de la semaine, par compte, avec leur statut. */
export async function teamWeek(db: Database, userId: string, workspaceId: string, weekStart: string, now: Date): Promise<TeamWeekAccount[]> {
  return asUser(db, userId, async (trx) => {
    const accounts = await trx
      .selectFrom('social_accounts as a')
      .leftJoin('users as u', 'u.id', 'a.holder_user_id')
      .select(['a.id', 'a.display_name', 'u.full_name'])
      .where('a.workspace_id', '=', workspaceId)
      .where('a.status', '<>', 'revoked')
      .orderBy('a.display_name')
      .execute();
    const rows = await baseQuery(trx)
      .where('p.workspace_id', '=', workspaceId)
      .where('p.week_start', '=', weekStart)
      .where('p.status', 'not in', ['remplace'])
      .orderBy('p.scheduled_at')
      .execute();
    const media = await mediaOf(trx, rows.map((row) => row.id));
    const blocks = await workspaceBlocks(trx, [workspaceId], now);
    const delegated = await trx
      .selectFrom('account_delegates')
      .select('account_id')
      .where('user_id', '=', userId)
      .where('workspace_id', '=', workspaceId)
      .execute();
    const delegatedAccounts = new Set(delegated.map((d) => d.account_id));
    return accounts.map((account) => ({
      accountId: account.id,
      accountName: account.display_name ?? 'Compte LinkedIn',
      holderName: account.full_name,
      posts: rows
        .filter((row) => row.account_id === account.id)
        .map((row) => toCard(row, media.get(row.id) ?? [], row.holder_user_id === userId || delegatedAccounts.has(row.account_id), now, blocks)),
    }));
  });
}

export interface WorkspaceSummary {
  readonly id: string;
  readonly name: string;
  readonly role: string | null;
  /** Une agence : hors propriétaire, l'abonnement n'est pas visible. */
  readonly orgKind: 'entreprise' | 'agence';
}

/** Espaces accessibles à la personne (la RLS ne renvoie que ceux-là). */
export async function listMyWorkspaces(db: Database, userId: string): Promise<WorkspaceSummary[]> {
  return asUser(db, userId, async (trx) => {
    const rows = await trx
      .selectFrom('workspaces as w')
      .leftJoin('workspace_members as m', (join) => join.onRef('m.workspace_id', '=', 'w.id').on('m.user_id', '=', userId))
      .leftJoin('organizations as o', 'o.id', 'w.org_id')
      .select(['w.id', 'w.name', 'm.role', 'o.kind as org_kind'])
      .orderBy('w.name')
      .execute();
    return rows.map((row) => ({ id: row.id, name: row.name, role: row.role, orgKind: row.org_kind === 'agence' ? ('agence' as const) : ('entreprise' as const) }));
  });
}

/** Image d'un post, si la personne peut voir le post (sert l'affichage des visuels). */
export async function findMediaForUser(db: Database, userId: string, assetId: string): Promise<{ storageKey: string; mime: string } | null> {
  return asUser(db, userId, async (trx) => {
    const row = await trx
      .selectFrom('media_assets')
      .select(['storage_key', 'mime'])
      .where('id', '=', assetId)
      .executeTakeFirst();
    return row === undefined ? null : { storageKey: row.storage_key, mime: row.mime };
  });
}

/** PUB-09 : lien du post publié à la main, ajouté par le titulaire ou un administrateur. */
export async function setManualPostUrl(db: Database, userId: string, postId: string, rawUrl: string, now: Date): Promise<void> {
  const url = normalizeLinkedInPostUrl(rawUrl);
  const post = await asUser(db, userId, async (trx) => {
    const row = await trx.selectFrom('posts').select(['workspace_id', 'account_id', 'published_manually']).where('id', '=', postId).executeTakeFirst();
    if (row === undefined) throw new NotFoundError('Post');
    const access = await loadAccess(trx, userId, row.workspace_id, row.account_id);
    if (!row.published_manually) throw new RefusedError('pas_manuel', 'Ce post n’a pas été envoyé pour publication manuelle.');
    if (access.relation !== 'holder' && !(access.actor.kind === 'user' && access.actor.isWorkspaceManager)) throw new ForbiddenError('setManualUrl');
    return row;
  });
  await asSystem(db, async (trx) => {
    await trx.updateTable('posts').set({ external_post_url: url }).where('id', '=', postId).execute();
    const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', post.workspace_id).executeTakeFirstOrThrow();
    await trx
      .insertInto('audit_log')
      .values({ org_id: ws.org_id, workspace_id: post.workspace_id, actor_user_id: userId, actor_kind: 'user', action: 'post.lien_manuel', entity: 'post', entity_id: postId, details: JSON.stringify({ url }), at: now })
      .execute();
  });
}

/**
 * PUB-07 : premier commentaire publié juste après le post (vide : aucun). `contentStamp` : ce
 * que la personne avait sous les yeux ; un post changé depuis est refusé.
 */
export async function setFirstComment(db: Database, userId: string, postId: string, rawText: string, now: Date, shown: { readonly contentStamp?: string } = {}): Promise<void> {
  const text = rawText.replace(/\r\n/g, '\n').trim();
  if (text.length > 1250) throw new RefusedError('commentaire_trop_long', 'Le commentaire doit faire 1 250 caractères au plus.');
  // VAL-03 : le commentaire part sur LinkedIn comme le texte, sans passage à compléter.
  if (hasBlockingMarkers(text)) throw new RefusedError('blocking_markers', 'Le commentaire contient [À COMPLÉTER] ou [À VÉRIFIER] : complétez-le d’abord.');
  // Tout dans la même transaction, post verrouillé : une validation ne peut pas passer entre
  // le contrôle et l'enregistrement du nouveau commentaire (on ne valide que ce qu'on a lu).
  await asUser(db, userId, async (trx) => {
    const row = await trx.selectFrom('posts').select(['id', 'workspace_id', 'account_id', 'status', 'first_comment', 'current_version_id']).where('id', '=', postId).forUpdate().executeTakeFirst();
    if (row === undefined) throw new NotFoundError('Post');
    const access = await loadAccess(trx, userId, row.workspace_id, row.account_id);
    if (!canEditPost(access)) throw new ForbiddenError('firstComment');
    if (!['brouillon', 'a_valider', 'modif', 'valide', 'erreur'].includes(row.status)) throw new RefusedError('post_parti', 'Ce post est déjà publié ou en cours de publication.');
    await assertContentUnchanged(trx, row, shown.contentStamp);
    // RÈG-07 : un commentaire changé par une personne non déléguée demande une nouvelle validation.
    if ((row.first_comment ?? '') !== text) await editablePost(trx, userId, postId, now, 'Premier commentaire modifié par une personne non déléguée : nouvelle validation nécessaire');
    await trx.updateTable('posts').set({ first_comment: text === '' ? null : text }).where('id', '=', postId).execute();
    const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', row.workspace_id).executeTakeFirstOrThrow();
    await trx
      .insertInto('audit_log')
      .values({ org_id: ws.org_id, workspace_id: row.workspace_id, actor_user_id: userId, actor_kind: 'user', action: 'post.premier_commentaire', entity: 'post', entity_id: postId, details: JSON.stringify({ length: text.length }), at: now })
      .execute();
  });
}

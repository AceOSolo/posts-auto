/**
 * Comptes LinkedIn d'un espace : connexion d'un profil par son titulaire (LNK-01),
 * consentement (LNK-09), un compte dans un seul espace actif (LNK-06), fiche (LNK-03),
 * déconnexion (LNK-05).
 *
 * Les jetons sont des données réservées au système : l'autorisation est vérifiée sous
 * l'identité de la personne (RLS), puis l'écriture des jetons se fait en contexte système.
 */
import { AUTO_VALIDATION_REASON, type Actor, PUBLISH_RECOVERY_WINDOW_HOURS, type PostStatus, applyPostCommand, accountBlock } from '@posts-auto/core';
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { type LinkedInOAuth } from '@posts-auto/linkedin';
import { sql } from 'kysely';
import { canConnectOwnProfile, loadAccess, workspaceRole } from '../access.ts';
import { canConnectAccount, connectRefusalMessage, trialStateForWorkspace } from '../billing/trial.ts';
import { spendConnectionApproval } from './connection-approval.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { accountProfileDefaults } from '../admin/platform.ts';
import { sendBackToValidation, sendFailedPostBackToValidation } from '../posts/revalidation.ts';
import { decideRetry, validationStaleSql } from '../posts/slot-recovery.ts';

/** Version du texte de consentement affiché (conservée avec chaque consentement). */
export const CONSENT_TEXT_VERSION = 'consentement-v1-2026-11';

export interface TokenEncryptor {
  encrypt(plaintext: string, boundTo: string): Uint8Array;
}

export interface ConnectProfileInput {
  readonly userId: string;
  readonly workspaceId: string;
  /** Code renvoyé par LinkedIn après autorisation. */
  readonly code: string;
  /** Consentement facultatif : utilisation de ses posts pour améliorer la rédaction (EDI-06, SUI-04). */
  readonly aiLearning: boolean;
  readonly ip?: string;
}

export interface ConnectedAccount {
  readonly accountId: string;
  readonly displayName: string;
  /** Le compte existait déjà dans l'espace (reconnexion, LNK-04). */
  readonly reconnected: boolean;
}

/**
 * Matrice 3.3 : un lecteur ne connecte pas de compte (il deviendrait facturable). Il garde le
 * droit de renouveler un profil dont il est déjà titulaire.
 */
export async function requireCanConnectProfile(db: Database, userId: string, workspaceId: string): Promise<void> {
  await asUser(db, userId, async (trx) => {
    const role = await workspaceRole(trx, userId, workspaceId);
    if (role === null) throw new NotFoundError('Espace');
    if (canConnectOwnProfile(role)) return;
    const held = await trx.selectFrom('social_accounts').select('id').where('workspace_id', '=', workspaceId).where('holder_user_id', '=', userId).where('kind', '=', 'profile').executeTakeFirst();
    if (held === undefined) throw new ForbiddenError('connectProfile');
  });
}

export async function connectProfile(
  db: Database,
  deps: { readonly oauth: LinkedInOAuth; readonly cipher: TokenEncryptor },
  input: ConnectProfileInput,
  now: Date,
): Promise<ConnectedAccount> {
  // Droit vérifié sous l'identité de la personne, avant tout appel à LinkedIn.
  await requireCanConnectProfile(db, input.userId, input.workspaceId);

  const tokens = await deps.oauth.exchangeCode(input.code, now);
  if (!tokens.scopes.includes('w_member_social')) {
    throw new RefusedError('publication_non_autorisee', 'La permission de publier n’a pas été accordée sur LinkedIn.');
  }
  const profile = await deps.oauth.memberProfile(tokens.accessToken);

  return asSystem(db, async (trx) => {
    const elsewhere = await trx
      .selectFrom('social_accounts')
      .select('id')
      .where('network', '=', 'linkedin')
      .where('external_urn', '=', profile.urn)
      .where('status', '<>', 'revoked')
      .where('workspace_id', '<>', input.workspaceId)
      .executeTakeFirst();
    if (elsewhere !== undefined) {
      throw new RefusedError('account_in_other_workspace', 'Ce profil LinkedIn est déjà connecté dans un autre espace (LNK-06).');
    }

    const existing = await trx
      .selectFrom('social_accounts')
      .select(['id', 'status'])
      .where('workspace_id', '=', input.workspaceId)
      .where('external_urn', '=', profile.urn)
      .orderBy('updated_at', 'desc')
      .executeTakeFirst();
    // ONB-06 : pendant l'essai, 3 comptes au plus ; après l'essai, aucun nouveau compte.
    // Une reconnexion (compte déjà dans l'espace) reste toujours possible.
    if (existing === undefined) {
      const allowed = canConnectAccount(await trialStateForWorkspace(trx, input.workspaceId, now));
      if (!allowed.ok) throw new RefusedError(allowed.code, connectRefusalMessage(allowed.code));
    }
    // Un compte de plus sur la facture d'une agence : décidé par son propriétaire (X2-03).
    if (existing === undefined || existing.status === 'revoked') await spendConnectionApproval(trx, input.userId, input.workspaceId);

    const values = {
      display_name: profile.name,
      avatar_url: profile.pictureUrl,
      holder_user_id: input.userId,
      // LNK-07 : renouveler la connexion ne lève pas une pause décidée par l'équipe.
      status: existing?.status === 'paused' ? ('paused' as const) : ('connected' as const),
    };
    const accountId = existing
      ? (await trx.updateTable('social_accounts').set(values).where('id', '=', existing.id).returning('id').executeTakeFirstOrThrow()).id
      : (
          await trx
            .insertInto('social_accounts')
            .values({ ...values, workspace_id: input.workspaceId, kind: 'profile', external_urn: profile.urn })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id;

    const tokenRow = {
      workspace_id: input.workspaceId,
      oauth_client_id: deps.oauth.clientId,
      access_token_enc: Buffer.from(deps.cipher.encrypt(tokens.accessToken, accountId)),
      refresh_token_enc: tokens.refreshToken === null ? null : Buffer.from(deps.cipher.encrypt(tokens.refreshToken, accountId)),
      scopes: [...tokens.scopes],
      expires_at: tokens.expiresAt,
      refresh_expires_at: tokens.refreshExpiresAt,
      last_checked_at: now,
      connected_by: input.userId,
      // Nouvelle connexion : les alertes d'expiration repartent de zéro (LNK-04).
      expiry_alerts_sent: [] as string[],
      revoked_at: null,
    };
    await trx
      .insertInto('social_tokens')
      .values({ account_id: accountId, ...tokenRow })
      .onConflict((oc) => oc.column('account_id').doUpdateSet(tokenRow))
      .execute();

    // LNK-09 : publication et conservation du profil sont nécessaires ; l'apprentissage est au choix.
    const wanted = new Set(['publish', 'store_profile', ...(input.aiLearning ? ['ai_learning'] : [])]);
    const active = await trx
      .selectFrom('account_consents')
      .select(['id', 'kind'])
      .where('account_id', '=', accountId)
      .where('user_id', '=', input.userId)
      .where('revoked_at', 'is', null)
      .execute();
    for (const consent of active) {
      // VAL-11 : « publier sans me demander » survit à une reconnexion ; il se retire à part.
      if (consent.kind !== 'auto_validate' && !wanted.has(consent.kind)) await trx.updateTable('account_consents').set({ revoked_at: now }).where('id', '=', consent.id).execute();
    }
    // M1 : sans consentement à l'apprentissage, l'empreinte de voix et les posts importés sont effacés.
    if (!wanted.has('ai_learning') && active.some((consent) => consent.kind === 'ai_learning')) {
      await trx.deleteFrom('reference_posts').where('account_id', '=', accountId).where('source', '=', 'archive').execute();
      await trx.deleteFrom('voice_fingerprints').where('account_id', '=', accountId).execute();
    }
    const missing = [...wanted].filter((kind) => !active.some((consent) => consent.kind === kind));
    if (missing.length > 0) {
      await trx
        .insertInto('account_consents')
        .values(
          missing.map((kind) => ({
            workspace_id: input.workspaceId,
            account_id: accountId,
            user_id: input.userId,
            kind,
            text_version: CONSENT_TEXT_VERSION,
            granted_at: now,
            ip: input.ip ?? null,
          })),
        )
        .execute();
    }

    await trx
      .insertInto('account_profiles')
      .values({ account_id: accountId, workspace_id: input.workspaceId, ...(await accountProfileDefaults(trx)) })
      .onConflict((oc) => oc.column('account_id').doNothing())
      .execute();

    if (existing !== undefined) await relaunchAfterReconnect(trx, accountId, now);

    const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', input.workspaceId).executeTakeFirstOrThrow();
    await trx
      .insertInto('audit_log')
      .values({
        org_id: ws.org_id,
        workspace_id: input.workspaceId,
        actor_user_id: input.userId,
        actor_kind: 'user',
        action: existing ? 'compte.reconnecte' : 'compte.connecte',
        entity: 'social_account',
        entity_id: accountId,
        details: JSON.stringify({ oauthClientId: deps.oauth.clientId, scopes: tokens.scopes, aiLearning: input.aiLearning }),
        ip: input.ip ?? null,
        at: now,
      })
      .execute();

    return { accountId, displayName: profile.name, reconnected: existing !== undefined };
  });
}

const DISCONNECTED_REASON = 'Compte LinkedIn déconnecté : nouvelle validation nécessaire après reconnexion';
const RECONNECTED_REASON = 'Compte LinkedIn reconnecté : le post reprend sa place dans la file';
const RECONNECTED_RETRY = 'La connexion LinkedIn est rétablie : utilisez « Réessayer la publication » pour relancer ce post.';
const PENDING_STATUSES = ['brouillon', 'a_valider', 'modif', 'refuse', 'valide'] as const;

interface RetryingPost {
  readonly id: string;
  readonly workspace_id: string;
  readonly account_id: string;
  readonly status: PostStatus;
  readonly scheduled_at: Date;
  readonly must_publish_by: Date | null;
}

/**
 * Posts du compte qui pourraient encore repartir seuls ou sur un clic, sans qu'aucun envoi ne
 * soit en cours. Restent à part : l'envoi en cours (il va au bout) et l'issue incertaine (le post
 * est peut-être en ligne : une personne doit vérifier). Un e-mail de publication manuelle encore
 * en file n'est pas parti : il s'arrête comme une relance. Parti, le post est déjà « publié ».
 */
async function unsentRetries(trx: Tx, accountId: string, now: Date): Promise<RetryingPost[]> {
  const rows = await trx
    .selectFrom('posts as p')
    .select(['p.id', 'p.workspace_id', 'p.account_id', 'p.status', 'p.scheduled_at', 'p.must_publish_by', 'p.publish_lease_until'])
    .select((eb) => [
      eb.exists(eb.selectFrom('publish_attempts as t').select('t.id').whereRef('t.post_id', '=', 'p.id').where('t.finished_at', 'is', null)).as('sending'),
      eb.selectFrom('publish_attempts as t').select('t.outcome').whereRef('t.post_id', '=', 'p.id').orderBy('t.attempt', 'desc').limit(1).as('last_outcome'),
    ])
    .where('p.account_id', '=', accountId)
    .where('p.status', 'in', ['en_publication', 'erreur'])
    .forUpdate('p')
    .execute();
  return rows.filter((row) => {
    if (row.status === 'erreur') return row.last_outcome !== 'unknown';
    if (row.sending) return false;
    return row.publish_lease_until === null || row.publish_lease_until.getTime() <= now.getTime();
  });
}

/**
 * LNK-04 : le compte est reconnecté. Un post en échec à cause de la connexion, encore dans sa
 * fenêtre de reprise, redevient validé et suit la règle unique de départ. Jamais un post à
 * l'issue incertaine ; jamais un post validé avant une déconnexion volontaire (LNK-05) : celui-là
 * repasse à valider. Au-delà de la fenêtre, le message dit quoi faire.
 */
export async function relaunchAfterReconnect(trx: Tx, accountId: string, now: Date): Promise<void> {
  const failed = await trx
    .selectFrom('posts as p')
    .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
    .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
    .select(['p.id', 'p.workspace_id', 'p.account_id', 'p.status', 'p.scheduled_at', 'p.must_publish_by', 'p.first_comment_has_markers', 'v.has_blocking_markers', 'a.status as account_status', 'a.publish_mode', validationStaleSql.as('validation_stale')])
    .where('p.account_id', '=', accountId)
    .where('p.status', '=', 'erreur')
    .forUpdate('p')
    .execute();
  for (const post of failed) {
    const last = await trx.selectFrom('publish_attempts').select(['outcome', 'http_status', 'error_code', 'finished_at']).where('post_id', '=', post.id).orderBy('attempt', 'desc').limit(1).executeTakeFirst();
    // Une issue incertaine attend qu'une personne vérifie LinkedIn, même après une déconnexion.
    if (last?.outcome === 'unknown') continue;
    if (post.validation_stale) {
      await sendFailedPostBackToValidation(trx, post, DISCONNECTED_REASON, 'deconnexion', now, { stopReason: 'compte_deconnecte' });
      continue;
    }
    if (last === undefined || last.outcome !== 'not_created' || !(last.http_status === 401 || last.error_code === 'auth')) continue;
    const inWindow = last.finished_at !== null && now.getTime() - last.finished_at.getTime() <= PUBLISH_RECOVERY_WINDOW_HOURS * 3_600_000;
    const eventOver = post.must_publish_by !== null && post.must_publish_by.getTime() < now.getTime();
    if (!inWindow || eventOver || post.has_blocking_markers !== false || post.first_comment_has_markers) {
      await trx.updateTable('posts').set({ last_error: RECONNECTED_RETRY }).where('id', '=', post.id).execute();
      continue;
    }
    const { decision, weekOf } = await decideRetry(trx, { ...post, block: accountBlock(post.account_status, post.publish_mode) }, now);
    // Compte encore en pause : le post reprendra sa place à la reprise (RÈG-22).
    if (decision.kind !== 'send' && decision.kind !== 'wait' && decision.kind !== 'blocked') {
      await trx.updateTable('posts').set({ last_error: RECONNECTED_RETRY }).where('id', '=', post.id).execute();
      continue;
    }
    const result = applyPostCommand({ status: 'erreur', hasBlockingMarkers: false }, { type: 'requeue', reason: RECONNECTED_REASON }, { kind: 'system' }, now);
    if (!result.ok) continue;
    const at = decision.kind === 'blocked' ? post.scheduled_at : decision.at;
    await trx
      .updateTable('posts')
      .set({
        status: result.status,
        last_error: null,
        next_publish_attempt_at: null,
        publish_lease_until: null,
        publish_resume_until: null,
        ...(at.getTime() !== post.scheduled_at.getTime() && { scheduled_at: at, week_start: weekOf(at) }),
      })
      .where('id', '=', post.id)
      .execute();
    await trx
      .insertInto('post_status_history')
      .values({ workspace_id: post.workspace_id, post_id: post.id, from_status: 'erreur', to_status: result.status, actor_kind: 'system', reason: RECONNECTED_REASON, at: now })
      .execute();
  }
}

/**
 * Coupe un compte dont le titulaire n'est plus là, dans la transaction système de l'appelant :
 * jeton supprimé, consentements retirés, posts non partis sortis du circuit, relances comprises.
 * Un envoi en cours n'est pas interrompu et une issue incertaine reste à vérifier. Renvoie le
 * nombre de posts retirés.
 */
export async function stopAccountInTx(trx: Tx, workspaceId: string, accountId: string, details: string, now: Date): Promise<number> {
  await trx.deleteFrom('social_tokens').where('account_id', '=', accountId).execute();
  await trx.updateTable('social_accounts').set({ status: 'revoked', disconnected_at: now }).where('id', '=', accountId).execute();
  await trx.updateTable('account_consents').set({ revoked_at: now }).where('account_id', '=', accountId).where('revoked_at', 'is', null).execute();
  const pending = await trx.selectFrom('posts').select(['id', 'status']).where('account_id', '=', accountId).where('status', 'in', [...PENDING_STATUSES]).forUpdate().execute();
  const retries = await unsentRetries(trx, accountId, now);
  let withdrawn = 0;
  for (const post of [...pending, ...retries]) {
    const command = post.status === 'en_publication' || post.status === 'erreur' ? ({ type: 'stopRetry', reason: 'compte_deconnecte', details } as const) : ({ type: 'abandon', reason: 'compte_deconnecte', details } as const);
    const result = applyPostCommand({ status: post.status, hasBlockingMarkers: false }, command, { kind: 'system' }, now);
    if (!result.ok) continue;
    await trx.updateTable('posts').set({ status: result.status, next_publish_attempt_at: null, publish_lease_until: null, publish_resume_until: null, published_manually: false, manual_send_id: null }).where('id', '=', post.id).execute();
    await trx
      .insertInto('post_status_history')
      .values({ workspace_id: workspaceId, post_id: post.id, from_status: result.change.from, to_status: result.change.to, actor_kind: 'system', reason: result.change.reason, at: now })
      .execute();
    withdrawn += 1;
  }
  return withdrawn;
}

/**
 * LNK-05 : jeton supprimé, compte révoqué, consentements retirés. Tout post non parti repasse
 * « à valider », relances comprises : rien ne repartira à la reconnexion sans nouvelle décision.
 */
export async function disconnectAccount(db: Database, userId: string, accountId: string, now: Date): Promise<void> {
  const workspaceId = await asUser(db, userId, async (trx) => {
    const account = await trx.selectFrom('social_accounts').select(['workspace_id']).where('id', '=', accountId).executeTakeFirst();
    if (account === undefined) throw new NotFoundError('Compte');
    const access = await loadAccess(trx, userId, account.workspace_id, accountId);
    const allowed = access.relation === 'holder' || access.role === 'owner' || access.role === 'admin';
    if (!allowed) throw new ForbiddenError('disconnect');
    return account.workspace_id;
  });

  await asSystem(db, async (trx) => {
    await trx.deleteFrom('social_tokens').where('account_id', '=', accountId).execute();
    await trx.updateTable('social_accounts').set({ status: 'revoked', disconnected_at: now }).where('id', '=', accountId).execute();
    await trx.updateTable('account_consents').set({ revoked_at: now }).where('account_id', '=', accountId).where('revoked_at', 'is', null).execute();

    const validated = await trx
      .selectFrom('posts')
      .select(['id', 'workspace_id', 'account_id', 'status'])
      .where('account_id', '=', accountId)
      .where('status', '=', 'valide')
      .forUpdate()
      .execute();
    for (const post of validated) await sendBackToValidation(trx, post, DISCONNECTED_REASON, 'deconnexion', now, { exceptUserId: userId });

    for (const post of await unsentRetries(trx, accountId, now)) {
      // En erreur, le post n'occupait plus son créneau. Sans créneau possible, il sort du
      // circuit avec une alerte : il ne reste jamais en erreur, prêt à repartir à la reconnexion.
      if (post.status === 'erreur') await sendFailedPostBackToValidation(trx, post, DISCONNECTED_REASON, 'deconnexion', now, { exceptUserId: userId, stopReason: 'compte_deconnecte' });
      else await sendBackToValidation(trx, post, DISCONNECTED_REASON, 'deconnexion', now, { exceptUserId: userId });
    }

    const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow();
    await trx
      .insertInto('audit_log')
      .values({ org_id: ws.org_id, workspace_id: workspaceId, actor_user_id: userId, actor_kind: 'user', action: 'compte.deconnecte', entity: 'social_account', entity_id: accountId, at: now })
      .execute();
  });
}

export const AUTO_VALIDATE_TEXT_VERSION = 'publier-sans-me-demander-v1-2026-11';
const AUTO_VALIDATE_OFF_REASON = 'Publication sans validation désactivée par le titulaire : nouvelle validation nécessaire';

/**
 * VAL-11 : « Publier sans me demander », retiré le 04/12/2026 (décision D2) : la politique IA de
 * LinkedIn interdit de publier un contenu généré par IA sans intervention de la personne. Il ne
 * s'active plus ; la désactivation reste possible et remet « à valider » les posts validés
 * automatiquement et pas encore partis.
 */
export async function setAutoValidate(db: Database, userId: string, accountId: string, enabled: boolean, now: Date, ip?: string): Promise<void> {
  if (enabled) throw new RefusedError('publication_auto_retiree', 'La publication sans validation n’est plus proposée : chaque post est validé par une personne avant de partir.');
  const account = await asUser(db, userId, async (trx) => {
    const row = await trx.selectFrom('social_accounts').select(['workspace_id', 'holder_user_id']).where('id', '=', accountId).executeTakeFirst();
    if (row === undefined) throw new NotFoundError('Compte');
    if (row.holder_user_id !== userId) throw new ForbiddenError('autoValidate');
    return row;
  });

  const system: Actor = { kind: 'system' };
  await asSystem(db, async (trx) => {
    const active = await trx
      .selectFrom('account_consents')
      .select('id')
      .where('account_id', '=', accountId)
      .where('user_id', '=', userId)
      .where('kind', '=', 'auto_validate')
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (enabled === (active !== undefined)) return;

    if (enabled) {
      await trx
        .insertInto('account_consents')
        .values({ workspace_id: account.workspace_id, account_id: accountId, user_id: userId, kind: 'auto_validate', text_version: AUTO_VALIDATE_TEXT_VERSION, granted_at: now, ip: ip ?? null })
        .execute();
    } else {
      await trx.updateTable('account_consents').set({ revoked_at: now }).where('id', '=', (active as { id: string }).id).execute();
      // Une relance en attente d'un post validé automatiquement n'est pas encore partie : elle s'arrête aussi.
      const retrying = new Set((await unsentRetries(trx, accountId, now)).map((post) => post.id));
      const automatic = await trx
        .selectFrom('posts as p')
        .select(['p.id', 'p.status'])
        .where('p.account_id', '=', accountId)
        .where('p.status', 'in', ['valide', 'en_publication', 'erreur'])
        .where('p.decided_by', 'is', null)
        .where(({ exists, selectFrom }) => exists(selectFrom('post_status_history as h').select('h.id').whereRef('h.post_id', '=', 'p.id').where('h.reason', '=', AUTO_VALIDATION_REASON)))
        .forUpdate('p')
        .execute();
      for (const post of automatic) {
        if (post.status !== 'valide' && !retrying.has(post.id)) continue;
        const command = post.status === 'valide' ? ({ type: 'withdraw', reason: AUTO_VALIDATE_OFF_REASON } as const) : ({ type: 'requireRevalidation', reason: AUTO_VALIDATE_OFF_REASON } as const);
        const result = applyPostCommand({ status: post.status, hasBlockingMarkers: false }, command, system, now);
        if (!result.ok) continue;
        await trx.updateTable('posts').set({ status: result.status, next_publish_attempt_at: null, publish_lease_until: null, publish_resume_until: null, last_error: null, published_manually: false, manual_send_id: null }).where('id', '=', post.id).execute();
        await trx
          .insertInto('post_status_history')
          .values({ workspace_id: account.workspace_id, post_id: post.id, from_status: post.status, to_status: result.status, actor_kind: 'user', actor_user_id: userId, reason: AUTO_VALIDATE_OFF_REASON, at: now })
          .execute();
      }
    }

    const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', account.workspace_id).executeTakeFirstOrThrow();
    await trx
      .insertInto('audit_log')
      .values({
        org_id: ws.org_id,
        workspace_id: account.workspace_id,
        actor_user_id: userId,
        actor_kind: 'user',
        action: enabled ? 'compte.validation_auto_activee' : 'compte.validation_auto_desactivee',
        entity: 'social_account',
        entity_id: accountId,
        ip: ip ?? null,
        at: now,
      })
      .execute();
  });
}

/** La personne a-t-elle un profil LinkedIn connecté (ou qui expire bientôt) ? */
export async function hasConnectedProfile(db: Database, userId: string): Promise<boolean> {
  const row = await asUser(db, userId, (trx) =>
    trx
      .selectFrom('social_accounts')
      .select('id')
      .where('holder_user_id', '=', userId)
      .where('kind', '=', 'profile')
      .where('status', 'in', ['connected', 'expiring'])
      .executeTakeFirst(),
  );
  return row !== undefined;
}

export interface AccountSummary {
  readonly id: string;
  readonly kind: 'profile' | 'page';
  readonly name: string;
  readonly avatarUrl: string | null;
  readonly status: string;
  readonly holderName: string | null;
  readonly holderUserId: string | null;
  readonly isMine: boolean;
  /** LNK-03 : échéance de la connexion (jeton de renouvellement s'il existe, sinon jeton d'accès). */
  readonly connectionExpiresAt: Date | null;
  readonly canDisconnect: boolean;
  /** PUB-09 : « manual » : envoi par e-mail au titulaire ; LNK-08 : « webhook » : scénario du client. */
  readonly publishMode: 'auto' | 'manual' | 'webhook';
  /** LNK-08 : adresse du webhook (hôte seulement), quand le compte publie par un scénario. */
  readonly webhookHost: string | null;
  /** VAL-11 : le titulaire a activé « publier sans me demander ». */
  readonly autoValidate: boolean;
  /** Au moins un créneau habituel : sans lui, aucun post n'a encore d'heure de départ. */
  readonly hasUsualSlots: boolean;
  /** Quelqu'un peut valider ses posts : son titulaire ou un validateur désigné. */
  readonly hasValidator: boolean;
}

/** LNK-03 : comptes d'un espace avec l'état de leur connexion. */
export async function listWorkspaceAccounts(db: Database, userId: string, workspaceId: string): Promise<AccountSummary[]> {
  const accounts = await asUser(db, userId, async (trx) => {
    const rows = await trx
      .selectFrom('social_accounts as a')
      .leftJoin('users as u', 'u.id', 'a.holder_user_id')
      .leftJoin('account_profiles as p', 'p.account_id', 'a.id')
      .select(['a.id', 'a.kind', 'a.display_name', 'a.avatar_url', 'a.status', 'a.holder_user_id', 'a.publish_mode', 'u.full_name', sql<number>`coalesce(jsonb_array_length(p.usual_slots), 0)`.as('usual_slots')])
      .where('a.workspace_id', '=', workspaceId)
      .where('a.status', '<>', 'revoked')
      .orderBy('a.kind', 'desc')
      .orderBy('a.display_name')
      .execute();
    const membership = await trx
      .selectFrom('workspace_members')
      .select('role')
      .where('workspace_id', '=', workspaceId)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    const owner = await trx
      .selectFrom('org_members as o')
      .innerJoin('workspaces as w', 'w.org_id', 'o.org_id')
      .select('o.role')
      .where('w.id', '=', workspaceId)
      .where('o.user_id', '=', userId)
      .where('o.role', '=', 'owner')
      .executeTakeFirst();
    return { rows, manager: owner !== undefined || membership?.role === 'admin' };
  });
  if (accounts.rows.length === 0) return [];

  const webhooks = await asSystem(db, (trx) =>
    trx
      .selectFrom('account_webhooks')
      .select(['account_id', 'url'])
      .where('account_id', 'in', accounts.rows.map((row) => row.id))
      .execute(),
  );
  // Échéances des jetons : table réservée au système, lue seulement pour les comptes visibles.
  const tokens = await asSystem(db, (trx) =>
    trx
      .selectFrom('social_tokens')
      .select(['account_id', 'expires_at', 'refresh_expires_at'])
      .where('account_id', 'in', accounts.rows.map((row) => row.id))
      .execute(),
  );
  const autoValidated = await asSystem(db, (trx) =>
    trx
      .selectFrom('account_consents')
      .select(['account_id', 'user_id'])
      .where('account_id', 'in', accounts.rows.map((row) => row.id))
      .where('kind', '=', 'auto_validate')
      .where('revoked_at', 'is', null)
      .execute(),
  );
  const delegated = await asSystem(db, (trx) =>
    trx
      .selectFrom('account_delegates')
      .select('account_id')
      .where('account_id', 'in', accounts.rows.map((row) => row.id))
      .execute(),
  );
  const withDelegate = new Set(delegated.map((row) => row.account_id));
  return accounts.rows.map((row) => {
    const token = tokens.find((t) => t.account_id === row.id);
    const isMine = row.holder_user_id === userId;
    return {
      id: row.id,
      kind: row.kind as 'profile' | 'page',
      name: row.display_name ?? 'Compte LinkedIn',
      avatarUrl: row.avatar_url,
      status: row.status,
      holderName: row.full_name,
      holderUserId: row.holder_user_id,
      isMine,
      connectionExpiresAt: token ? (token.refresh_expires_at ?? token.expires_at) : null,
      canDisconnect: isMine || accounts.manager,
      publishMode: row.publish_mode === 'manual' ? 'manual' : row.publish_mode === 'webhook' ? 'webhook' : 'auto',
      webhookHost: (() => {
        const hook = webhooks.find((w) => w.account_id === row.id);
        return hook === undefined ? null : new URL(hook.url).host;
      })(),
      autoValidate: autoValidated.some((consent) => consent.account_id === row.id && consent.user_id === row.holder_user_id),
      hasUsualSlots: row.usual_slots > 0,
      hasValidator: row.holder_user_id !== null || withDelegate.has(row.id),
    };
  });
}

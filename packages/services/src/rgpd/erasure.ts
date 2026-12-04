/**
 * Effacement des données (RGPD, article 17 ; politique de confidentialité publiée).
 *
 * Trois suppressions à la demande, toujours en deux temps : confirmation par la saisie du nom
 * (ou de l'adresse), puis délai pendant lequel tout s'annule en un clic.
 * - une organisation, par son propriétaire ;
 * - un espace (un client d'agence), par le propriétaire ;
 * - un compte personnel, par la personne elle-même.
 *
 * Et une purge automatique, aux durées publiées : 90 jours après la fin de l'abonnement, de
 * l'essai ou de la suspension pour impayé.
 *
 * Garde-fous contre une purge par erreur :
 * - rien n'est supprimé sans préavis : le dernier avertissement part au moins 24 h avant, et la
 *   date recule s'il n'a pas pu partir à temps ;
 * - la situation est relue sous verrou juste avant de supprimer, y compris pour une suppression
 *   demandée : un client qui paie, ou dont le paiement est en cours, n'est jamais supprimé ;
 * - l'abonnement est annulé chez le fournisseur avant la suppression ; si ce n'est pas possible,
 *   rien n'est supprimé, la passe suivante réessaie et l'éditeur est alerté ;
 * - une suspension décidée par l'éditeur ne déclenche jamais de purge ;
 * - chaque suppression ne vise qu'une organisation, un espace ou une personne désignés.
 */
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { sql } from 'kysely';
import { workspaceRole } from '../access.ts';
import { stopAccountInTx } from '../accounts/accounts.ts';
import { isOrgSuspended } from '../admin/suspension.ts';
import { audit } from '../audit.ts';
import { UNPAID_SUSPENSION_DAYS } from '../billing/allowance.ts';
import type { BillingProvider, ProviderSubscription } from '../billing/stripe.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { alertEditor, firstWorkspace, liftOrgClosure, orgRecipients, orgStatusForSubscription, subscriptionContinues, subscriptionRunsUntil } from './closure.ts';

/** Durée publiée : conservation après la fin de l'abonnement, de l'essai ou de la suspension. */
export const RETENTION_DAYS = 90;
export const ORG_CLOSURE_GRACE_DAYS = 30;
export const WORKSPACE_DELETION_GRACE_DAYS = 30;
/** Plus court que les autres : le RGPD demande une réponse sous un mois. */
export const ACCOUNT_DELETION_GRACE_DAYS = 14;

/** Préavis avant toute suppression, du plus éloigné au plus proche. */
export const ERASURE_NOTICE_STEPS = [
  { key: 'j30', days: 30 },
  { key: 'j7', days: 7 },
  { key: 'j1', days: 1 },
] as const;
const FINAL_STEP = 'j1';

export type ErasureReason = 'demande' | 'resiliation' | 'essai' | 'impaye';

const DAY = 86_400_000;
const inDays = (at: Date, days: number) => new Date(at.getTime() + days * DAY);
const later = (a: Date, b: Date) => (a.getTime() >= b.getTime() ? a : b);
const sameName = (a: string, b: string) => {
  const clean = (value: string) => value.trim().replace(/\s+/g, ' ').toLocaleLowerCase('fr');
  return clean(a) === clean(b);
};

export interface RetentionFacts {
  readonly orgStatus: string;
  readonly trialEndsAt: Date | null;
  readonly editorSuspended: boolean;
  readonly subscription: { readonly status: string; readonly currentPeriodEnd: Date; readonly pastDueSince: Date | null } | null;
}

/**
 * Date de suppression que donne la durée publiée, ou null si l'organisation n'est pas concernée :
 * abonnement en cours, impayé pas encore suspendu, essai en cours, client pilote (sans date
 * d'essai ni abonnement), ou suspension décidée par l'éditeur.
 */
export function retentionRule(facts: RetentionFacts, now: Date): { readonly dueAt: Date; readonly reason: Exclude<ErasureReason, 'demande'> } | null {
  if (facts.editorSuspended) return null;
  const sub = facts.subscription;
  if (sub !== null && sub.status !== 'incomplete') {
    if (sub.pastDueSince !== null && facts.orgStatus === 'suspended') return { dueAt: inDays(sub.pastDueSince, UNPAID_SUSPENSION_DAYS + RETENTION_DAYS), reason: 'impaye' };
    if (sub.status === 'canceled' && sub.pastDueSince === null) return { dueAt: inDays(sub.currentPeriodEnd, RETENTION_DAYS), reason: 'resiliation' };
    return null;
  }
  if (facts.trialEndsAt !== null && facts.trialEndsAt.getTime() <= now.getTime()) return { dueAt: inDays(facts.trialEndsAt, RETENTION_DAYS), reason: 'essai' };
  return null;
}

/** Le préavis à envoyer maintenant (le plus urgent non envoyé), ou null. */
export function dueNotice(dueAt: Date, sent: readonly string[], now: Date): (typeof ERASURE_NOTICE_STEPS)[number] | null {
  const daysLeft = (dueAt.getTime() - now.getTime()) / DAY;
  return [...ERASURE_NOTICE_STEPS].reverse().find((step) => daysLeft <= step.days && !sent.includes(step.key)) ?? null;
}

/** Préavis considérés comme faits une fois celui-ci envoyé (pas de rafale). */
const noticesThrough = (step: (typeof ERASURE_NOTICE_STEPS)[number], sent: readonly string[]) => [...new Set([...sent, ...ERASURE_NOTICE_STEPS.filter((s) => s.days >= step.days).map((s) => s.key)])];

interface NoticePayload {
  readonly scope: 'organisation' | 'espace' | 'compte';
  readonly name: string;
  readonly reason: ErasureReason;
  readonly dueAt: Date;
  readonly step: string;
}

async function enqueueNotice(trx: Tx, userIds: readonly string[], workspaceId: string | null, notice: NoticePayload, now: Date): Promise<void> {
  if (userIds.length === 0) return;
  const payload = JSON.stringify({ ...notice, dueAt: notice.dueAt.toISOString() });
  await trx
    .insertInto('notifications')
    .values(userIds.flatMap((userId) => (['email', 'in_app'] as const).map((channel) => ({ user_id: userId, workspace_id: workspaceId, kind: 'suppression_programmee', channel, payload, created_at: now }))))
    .execute();
}

async function requireOwner(db: Database, userId: string, workspaceId: string): Promise<{ orgId: string; workspaceName: string }> {
  return asUser(db, userId, async (trx) => {
    const role = await workspaceRole(trx, userId, workspaceId);
    if (role === null) throw new NotFoundError('Espace');
    if (role !== 'owner') throw new ForbiddenError('manageOrganization');
    const ws = await trx.selectFrom('workspaces').select(['org_id', 'name']).where('id', '=', workspaceId).executeTakeFirstOrThrow();
    return { orgId: ws.org_id, workspaceName: ws.name };
  });
}

// ---------------------------------------------------------------------------
// Fermeture d'une organisation
// ---------------------------------------------------------------------------

export interface OrgErasureStatus {
  readonly orgName: string;
  readonly closureDueAt: Date | null;
  /** Suppression prévue par la durée de conservation, sans demande du client. */
  readonly retention: { readonly dueAt: Date; readonly reason: ErasureReason } | null;
  /** Un abonnement en cours doit d'abord être résilié. */
  readonly subscriptionBlocksClosure: boolean;
}

async function subscriptionFacts(trx: Tx, orgId: string) {
  const sub = await trx.selectFrom('subscriptions').select(['status', 'cancel_at_period_end', 'current_period_end']).where('org_id', '=', orgId).executeTakeFirst();
  return sub === undefined ? null : { status: sub.status, cancelAtPeriodEnd: sub.cancel_at_period_end, currentPeriodEnd: sub.current_period_end };
}

const subscriptionBlocks = async (trx: Tx, orgId: string): Promise<boolean> => subscriptionContinues(await subscriptionFacts(trx, orgId));

export async function orgErasureStatus(db: Database, userId: string, workspaceId: string): Promise<OrgErasureStatus> {
  const { orgId } = await requireOwner(db, userId, workspaceId);
  return asSystem(db, async (trx) => {
    const org = await trx.selectFrom('organizations').select(['name', 'erasure_due_at', 'erasure_reason']).where('id', '=', orgId).executeTakeFirstOrThrow();
    const requested = org.erasure_reason === 'demande';
    return {
      orgName: org.name,
      closureDueAt: requested ? org.erasure_due_at : null,
      retention: !requested && org.erasure_due_at !== null ? { dueAt: org.erasure_due_at, reason: org.erasure_reason as ErasureReason } : null,
      subscriptionBlocksClosure: await subscriptionBlocks(trx, orgId),
    };
  });
}

/** Le propriétaire demande la fermeture : le service s'arrête, tout s'efface à la date annoncée. */
export async function requestOrgClosure(db: Database, userId: string, workspaceId: string, confirmation: string, now: Date): Promise<Date> {
  const { orgId } = await requireOwner(db, userId, workspaceId);
  return asSystem(db, async (trx) => {
    const org = await trx.selectFrom('organizations').select(['name', 'status', 'erasure_due_at', 'erasure_reason']).where('id', '=', orgId).forUpdate().executeTakeFirstOrThrow();
    if (!sameName(confirmation, org.name)) throw new RefusedError('confirmation_incorrecte', 'Le nom saisi ne correspond pas.');
    if (org.erasure_reason === 'demande' && org.erasure_due_at !== null) return org.erasure_due_at;
    const facts = await subscriptionFacts(trx, orgId);
    if (subscriptionContinues(facts)) throw new RefusedError('abonnement_actif', 'Résiliez d’abord l’abonnement.');
    // Résilié à l'échéance : la suppression attend la fin de la période payée.
    const earliest = inDays(now, ORG_CLOSURE_GRACE_DAYS);
    const paidUntil = subscriptionRunsUntil(facts, now);
    const dueAt = paidUntil === null ? earliest : later(earliest, paidUntil);
    await trx
      .updateTable('organizations')
      .set({
        erasure_due_at: dueAt,
        erasure_reason: 'demande',
        // Date au-delà de 30 jours : le préavis de J-30 repartira à son heure.
        erasure_notices: dueAt.getTime() > earliest.getTime() ? [] : ['j30'],
        erasure_last_notice_at: now,
        closure_requested_by: userId,
        closure_previous_status: org.status === 'closed' ? 'active' : (org.status as 'active' | 'past_due' | 'suspended'),
        status: 'closed',
      })
      .where('id', '=', orgId)
      .execute();
    await enqueueNotice(trx, await orgRecipients(trx, orgId), workspaceId, { scope: 'organisation', name: org.name, reason: 'demande', dueAt, step: 'j30' }, now);
    await audit(trx, { workspaceId, actorUserId: userId, action: 'organisation.fermeture_demandee', entity: 'organization', entityId: orgId, details: { dueAt: dueAt.toISOString() }, at: now });
    return dueAt;
  });
}

export async function cancelOrgClosure(db: Database, userId: string, workspaceId: string, now: Date): Promise<void> {
  const { orgId } = await requireOwner(db, userId, workspaceId);
  await asSystem(db, async (trx) => {
    const org = await trx.selectFrom('organizations').select(['erasure_reason', 'closure_previous_status']).where('id', '=', orgId).forUpdate().executeTakeFirstOrThrow();
    if (org.erasure_reason !== 'demande') return;
    await trx
      .updateTable('organizations')
      .set({ erasure_due_at: null, erasure_reason: null, erasure_notices: [], erasure_last_notice_at: null, closure_requested_by: null, closure_previous_status: null, status: org.closure_previous_status ?? 'active' })
      .where('id', '=', orgId)
      .execute();
    await audit(trx, { workspaceId, actorUserId: userId, action: 'organisation.fermeture_annulee', entity: 'organization', entityId: orgId, details: {}, at: now });
  });
}

// ---------------------------------------------------------------------------
// Suppression d'un espace (un client d'agence)
// ---------------------------------------------------------------------------

export async function requestWorkspaceDeletion(db: Database, userId: string, workspaceId: string, confirmation: string, now: Date): Promise<Date> {
  const { orgId } = await requireOwner(db, userId, workspaceId);
  return asSystem(db, async (trx) => {
    await trx.selectFrom('organizations').select('id').where('id', '=', orgId).forUpdate().executeTakeFirstOrThrow();
    const ws = await trx.selectFrom('workspaces').select(['name', 'status', 'deletion_due_at']).where('id', '=', workspaceId).forUpdate().executeTakeFirstOrThrow();
    if (!sameName(confirmation, ws.name)) throw new RefusedError('confirmation_incorrecte', 'Le nom saisi ne correspond pas.');
    if (ws.deletion_due_at !== null) return ws.deletion_due_at;
    const others = await trx.selectFrom('workspaces').select('id').where('org_id', '=', orgId).where('id', '<>', workspaceId).where('deletion_due_at', 'is', null).execute();
    if (others.length === 0) throw new RefusedError('dernier_espace', 'C’est le dernier espace : fermez plutôt l’organisation.');
    const dueAt = inDays(now, WORKSPACE_DELETION_GRACE_DAYS);
    await trx
      .updateTable('workspaces')
      .set({ deletion_due_at: dueAt, deletion_requested_by: userId, deletion_previous_status: ws.status === 'paused' ? 'paused' : 'active', deletion_notices: ['j30'], status: 'closed' })
      .where('id', '=', workspaceId)
      .execute();
    await enqueueNotice(trx, await orgRecipients(trx, orgId), workspaceId, { scope: 'espace', name: ws.name, reason: 'demande', dueAt, step: 'j30' }, now);
    await audit(trx, { workspaceId, actorUserId: userId, action: 'espace.suppression_demandee', entity: 'workspace', entityId: workspaceId, details: { dueAt: dueAt.toISOString() }, at: now });
    return dueAt;
  });
}

export async function cancelWorkspaceDeletion(db: Database, userId: string, workspaceId: string, now: Date): Promise<void> {
  await requireOwner(db, userId, workspaceId);
  await asSystem(db, async (trx) => {
    const ws = await trx.selectFrom('workspaces').select(['deletion_due_at', 'deletion_previous_status']).where('id', '=', workspaceId).forUpdate().executeTakeFirstOrThrow();
    if (ws.deletion_due_at === null) return;
    await trx
      .updateTable('workspaces')
      .set({ deletion_due_at: null, deletion_requested_by: null, deletion_previous_status: null, deletion_notices: [], status: ws.deletion_previous_status ?? 'active' })
      .where('id', '=', workspaceId)
      .execute();
    await audit(trx, { workspaceId, actorUserId: userId, action: 'espace.suppression_annulee', entity: 'workspace', entityId: workspaceId, details: {}, at: now });
  });
}

// ---------------------------------------------------------------------------
// Suppression d'un compte personnel
// ---------------------------------------------------------------------------

export interface AccountDeletionStatus {
  readonly dueAt: Date | null;
  /** Organisations dont la personne est seule propriétaire : à transmettre ou à fermer d'abord. */
  readonly ownedOrganizations: readonly { readonly name: string; readonly workspaceId: string | null }[];
}

async function blockingOrgs(trx: Tx, userId: string): Promise<{ orgId: string; name: string; workspaceId: string | null }[]> {
  const owned = await trx
    .selectFrom('org_members as o')
    .innerJoin('organizations as g', 'g.id', 'o.org_id')
    .select(['o.org_id', 'g.name', 'g.erasure_reason'])
    .where('o.user_id', '=', userId)
    .where('o.role', '=', 'owner')
    .execute();
  const blocking: { orgId: string; name: string; workspaceId: string | null }[] = [];
  for (const org of owned) {
    // Une fermeture demandée libère le propriétaire, sauf si l'abonnement continue : elle sera levée.
    if (org.erasure_reason === 'demande' && !(await subscriptionBlocks(trx, org.org_id))) continue;
    const other =await trx.selectFrom('org_members').select('user_id').where('org_id', '=', org.org_id).where('role', '=', 'owner').where('user_id', '<>', userId).executeTakeFirst();
    if (other === undefined) blocking.push({ orgId: org.org_id, name: org.name, workspaceId: await firstWorkspace(trx, org.org_id) });
  }
  return blocking;
}

export async function accountDeletionStatus(db: Database, userId: string): Promise<AccountDeletionStatus> {
  return asSystem(db, async (trx) => {
    const user = await trx.selectFrom('users').select('deletion_due_at').where('id', '=', userId).executeTakeFirstOrThrow();
    return { dueAt: user.deletion_due_at, ownedOrganizations: (await blockingOrgs(trx, userId)).map(({ name, workspaceId }) => ({ name, workspaceId })) };
  });
}

/**
 * La personne demande la suppression de son compte, en saisissant son adresse. Ses profils
 * LinkedIn sont mis en pause tout de suite : plus rien ne part en son nom pendant le délai.
 */
export async function requestAccountDeletion(db: Database, userId: string, confirmation: string, now: Date): Promise<Date> {
  return asSystem(db, async (trx) => {
    const user = await trx.selectFrom('users').select(['email', 'full_name', 'deletion_due_at']).where('id', '=', userId).forUpdate().executeTakeFirstOrThrow();
    if (!sameName(confirmation, user.email)) throw new RefusedError('confirmation_incorrecte', 'L’adresse saisie ne correspond pas.');
    if (user.deletion_due_at !== null) return user.deletion_due_at;
    if ((await trx.selectFrom('platform_admins').select('user_id').where('user_id', '=', userId).executeTakeFirst()) !== undefined) {
      throw new RefusedError('admin_plateforme', 'Un compte du back-office ne se supprime pas ici.');
    }
    if ((await blockingOrgs(trx, userId)).length > 0) throw new RefusedError('proprietaire_a_remplacer', 'Transmettez la propriété de votre organisation, ou fermez-la, avant de supprimer votre compte.');
    const held = await trx
      .selectFrom('social_accounts')
      .select('id')
      .where('holder_user_id', '=', userId)
      .where('kind', '=', 'profile')
      .where('status', 'in', ['connected', 'expiring', 'expired'])
      .forUpdate()
      .execute();
    const paused = held.map((a) => a.id);
    if (paused.length > 0) await trx.updateTable('social_accounts').set({ status: 'paused' }).where('id', 'in', paused).execute();
    const dueAt = inDays(now, ACCOUNT_DELETION_GRACE_DAYS);
    await trx.updateTable('users').set({ deletion_due_at: dueAt, deletion_notices: ['j30'], deletion_paused_accounts: paused }).where('id', '=', userId).execute();
    await enqueueNotice(trx, [userId], null, { scope: 'compte', name: user.full_name ?? user.email, reason: 'demande', dueAt, step: 'j30' }, now);
    return dueAt;
  });
}

/** Annulation : le compte reste, et les profils mis en pause par la demande reprennent. */
export async function cancelAccountDeletion(db: Database, userId: string, now: Date): Promise<void> {
  await asSystem(db, async (trx) => {
    const user = await trx.selectFrom('users').select(['deletion_due_at', 'deletion_paused_accounts']).where('id', '=', userId).forUpdate().executeTakeFirstOrThrow();
    if (user.deletion_due_at === null) return;
    for (const accountId of user.deletion_paused_accounts) {
      const account = await trx.selectFrom('social_accounts').select(['status', 'holder_user_id']).where('id', '=', accountId).forUpdate().executeTakeFirst();
      if (account === undefined || account.status !== 'paused' || account.holder_user_id !== userId) continue;
      const token = await trx.selectFrom('social_tokens').select(['expires_at', 'refresh_expires_at']).where('account_id', '=', accountId).executeTakeFirst();
      const valid = token !== undefined && (token.refresh_expires_at ?? token.expires_at).getTime() > now.getTime();
      await trx.updateTable('social_accounts').set({ status: valid ? 'connected' : 'expired' }).where('id', '=', accountId).execute();
    }
    await trx.updateTable('users').set({ deletion_due_at: null, deletion_notices: [], deletion_paused_accounts: [] }).where('id', '=', userId).execute();
  });
}

/** Une suppression à venir qui concerne la personne, pour l'annoncer en tête de page. */
export interface PendingErasure {
  readonly key: string;
  readonly scope: 'compte' | 'organisation' | 'espace';
  readonly name: string;
  readonly dueAt: Date;
  /** Page où l'annuler ou l'éviter ; null pour qui n'a pas ce droit. */
  readonly href: string | null;
}

/**
 * Suppressions à venir pour la personne : son compte, les organisations qu'elle possède, et les
 * organisations ou espaces dont elle est membre quand la fermeture est demandée.
 */
export async function myPendingErasures(db: Database, userId: string): Promise<PendingErasure[]> {
  return asSystem(db, async (trx) => {
    const result: PendingErasure[] = [];
    const user = await trx.selectFrom('users').select(['deletion_due_at', 'email']).where('id', '=', userId).executeTakeFirst();
    if (user?.deletion_due_at) result.push({ key: 'compte', scope: 'compte', name: user.email, dueAt: user.deletion_due_at, href: '/moi' });
    const owned = await trx.selectFrom('org_members').select('org_id').where('user_id', '=', userId).where('role', '=', 'owner').execute();
    const ownedIds = new Set(owned.map((o) => o.org_id));
    const member = await trx.selectFrom('workspace_members as m').innerJoin('workspaces as w', 'w.id', 'm.workspace_id').select('w.org_id').distinct().where('m.user_id', '=', userId).execute();
    const orgIds = [...new Set([...ownedIds, ...member.map((m) => m.org_id)])];
    if (orgIds.length === 0) return result;
    const orgs = await trx.selectFrom('organizations').select(['id', 'name', 'erasure_due_at', 'erasure_reason']).where('id', 'in', orgIds).where('erasure_due_at', 'is not', null).execute();
    for (const org of orgs) {
      const isOwner = ownedIds.has(org.id);
      if (org.erasure_reason !== 'demande' && !isOwner) continue;
      const first = await firstWorkspace(trx, org.id);
      const page = org.erasure_reason === 'demande' ? 'espaces' : 'abonnement';
      result.push({ key: `org-${org.id}`, scope: 'organisation', name: org.name, dueAt: org.erasure_due_at as Date, href: isOwner && first !== null ? `/${page}/${first}` : null });
    }
    const spaces = await trx.selectFrom('workspaces').select(['id', 'org_id', 'name', 'deletion_due_at']).where('org_id', 'in', orgIds).where('deletion_due_at', 'is not', null).execute();
    const mine = await trx.selectFrom('workspace_members').select('workspace_id').where('user_id', '=', userId).execute();
    const mineIds = new Set(mine.map((m) => m.workspace_id));
    // ROL-02 : un membre n'apprend rien sur les autres clients de l'agence.
    for (const space of spaces.filter((s) => ownedIds.has(s.org_id) || mineIds.has(s.id))) {
      result.push({ key: `espace-${space.id}`, scope: 'espace', name: space.name, dueAt: space.deletion_due_at as Date, href: ownedIds.has(space.org_id) ? `/espaces/${space.id}` : null });
    }
    return result;
  });
}

// ---------------------------------------------------------------------------
// Suppression effective
// ---------------------------------------------------------------------------

/** Efface une personne et ce qui ne dépend que d'elle ; renvoie les fichiers à retirer du stockage. */
async function eraseUser(trx: Tx, userId: string, now: Date): Promise<string[]> {
  const user = await trx.selectFrom('users').select('email').where('id', '=', userId).executeTakeFirst();
  if (user === undefined) return [];
  const held = await trx.selectFrom('social_accounts').select(['id', 'kind', 'status', 'workspace_id']).where('holder_user_id', '=', userId).forUpdate().execute();
  for (const account of held) {
    if (account.kind === 'profile') {
      if (account.status !== 'revoked') await stopAccountInTx(trx, account.workspace_id, account.id, 'Compte de la personne supprimé', now);
      // Les posts déjà publiés restent dans l'historique de l'organisation, sans identifier la personne.
      await trx.updateTable('social_accounts').set({ holder_user_id: null, display_name: 'Profil supprimé', avatar_url: null, profile_url: null, external_urn: `urn:supprime:${account.id}` }).where('id', '=', account.id).execute();
    } else {
      await trx.updateTable('social_accounts').set({ holder_user_id: null }).where('id', '=', account.id).execute();
    }
  }
  const avatars = await trx.selectFrom('account_avatars as av').innerJoin('media_assets as m', 'm.id', 'av.asset_id').select(['m.id', 'm.storage_key']).where('av.consented_by', '=', userId).execute();
  await trx.deleteFrom('account_avatars').where('consented_by', '=', userId).execute();
  const keys: string[] = [];
  for (const avatar of avatars) {
    const used = await trx.selectFrom('post_media').select('asset_id').where('asset_id', '=', avatar.id).executeTakeFirst();
    if (used !== undefined) continue;
    await trx.deleteFrom('media_assets').where('id', '=', avatar.id).execute();
    keys.push(avatar.storage_key);
  }
  // Ses demandes de post restent à l'espace, sans son nom (la clé étrangère les supprimerait).
  await trx.updateTable('post_requests').set({ created_by: null, requester_label: 'Personne supprimée' }).where('created_by', '=', userId).execute();
  await trx.deleteFrom('login_tokens').where('email', '=', user.email).execute();
  await trx.deleteFrom('password_login_failures').where('email', '=', user.email).execute();
  await trx.deleteFrom('signup_requests').where('email', '=', user.email).execute();
  await trx.updateTable('terms_acceptances').set({ ip: null }).where('user_id', '=', userId).execute();
  await trx.deleteFrom('users').where('id', '=', userId).execute();
  return keys;
}

/** Personnes qui n'appartiennent plus à rien après une suppression. */
async function eraseOrphans(trx: Tx, candidates: readonly string[], now: Date): Promise<string[]> {
  const keys: string[] = [];
  for (const userId of new Set(candidates)) {
    const member = await trx.selectFrom('workspace_members').select('user_id').where('user_id', '=', userId).executeTakeFirst();
    const orgMember = await trx.selectFrom('org_members').select('user_id').where('user_id', '=', userId).executeTakeFirst();
    const admin = await trx.selectFrom('platform_admins').select('user_id').where('user_id', '=', userId).executeTakeFirst();
    // Encore titulaire d'un profil connecté ailleurs : ce compte ne dépend pas de ce qui vient d'être supprimé.
    const heldElsewhere = await trx.selectFrom('social_accounts').select('id').where('holder_user_id', '=', userId).where('status', '<>', 'revoked').executeTakeFirst();
    if (member === undefined && orgMember === undefined && admin === undefined && heldElsewhere === undefined) keys.push(...(await eraseUser(trx, userId, now)));
  }
  return keys;
}

async function purgeOrg(trx: Tx, orgId: string, now: Date): Promise<string[]> {
  const media = await trx.selectFrom('media_assets as m').innerJoin('workspaces as w', 'w.id', 'm.workspace_id').select('m.storage_key').where('w.org_id', '=', orgId).execute();
  const members = await trx.selectFrom('workspace_members as m').innerJoin('workspaces as w', 'w.id', 'm.workspace_id').select('m.user_id').where('w.org_id', '=', orgId).execute();
  const orgMembers = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', orgId).execute();
  await trx.updateTable('terms_acceptances').set({ ip: null }).where('org_id', '=', orgId).execute();
  await trx.deleteFrom('organizations').where('id', '=', orgId).execute();
  const orphanKeys = await eraseOrphans(trx, [...members, ...orgMembers].map((m) => m.user_id), now);
  return [...media.map((m) => m.storage_key), ...orphanKeys];
}

async function purgeWorkspace(trx: Tx, workspaceId: string, now: Date): Promise<string[]> {
  const media = await trx.selectFrom('media_assets').select('storage_key').where('workspace_id', '=', workspaceId).execute();
  const members = await trx.selectFrom('workspace_members').select('user_id').where('workspace_id', '=', workspaceId).execute();
  await trx.deleteFrom('workspaces').where('id', '=', workspaceId).execute();
  const orphanKeys = await eraseOrphans(trx, members.map((m) => m.user_id), now);
  return [...media.map((m) => m.storage_key), ...orphanKeys];
}

export interface ErasureReport {
  readonly notices: number;
  readonly purgedOrganizations: readonly string[];
  readonly purgedWorkspaces: readonly string[];
  readonly purgedUsers: readonly string[];
  /** Fichiers à retirer du stockage. */
  readonly storageKeys: readonly string[];
  /** Cibles en échec : rien n'a été supprimé pour elles, la prochaine passe les reprend. */
  readonly failed: readonly string[];
}

/** Ce statut chez le fournisseur laisse-t-il supprimer l'organisation pour ce motif ? */
function providerAllowsPurge(sub: ProviderSubscription, reason: ErasureReason, now: Date): boolean {
  if (sub.cancelAtPeriodEnd && sub.currentPeriodEnd !== null && sub.currentPeriodEnd.getTime() <= now.getTime()) return true;
  if (sub.status === 'active' || sub.status === 'incomplete') return false;
  return reason === 'impaye';
}

/** Alerte l'éditeur d'une suppression reportée, au plus une fois par jour et par organisation. */
async function alertDeferredPurge(trx: Tx, org: { readonly id: string; readonly name: string }, cause: string, now: Date): Promise<void> {
  const recent = await trx
    .selectFrom('notifications')
    .select('id')
    .where('kind', '=', 'purge_reportee')
    .where(sql<string>`payload->>'orgId'`, '=', org.id)
    .where('created_at', '>', new Date(now.getTime() - DAY))
    .limit(1)
    .executeTakeFirst();
  if (recent === undefined) await alertEditor(trx, 'purge_reportee', { orgId: org.id, orgName: org.name, cause }, now);
}

/**
 * Juste avant de supprimer : le fournisseur dit ce qui court vraiment (un événement a pu se
 * perdre), puis tout abonnement restant est annulé. Renvoie false si la suppression doit attendre.
 */
async function settleSubscriptionsBeforePurge(
  trx: Tx,
  org: { readonly id: string; readonly name: string; readonly stripe_customer_id: string | null },
  localSubscriptionId: string | null,
  reason: ErasureReason,
  provider: BillingProvider | null,
  now: Date,
  report: { failed: string[] },
): Promise<boolean> {
  if (org.stripe_customer_id === null && localSubscriptionId === null) return true;
  const defer = async (cause: 'fournisseur_absent' | 'annulation_impossible' | 'abonnement_actif') => {
    report.failed.push(org.id);
    await alertDeferredPurge(trx, org, cause, now);
    return false;
  };
  if (provider === null) return defer('fournisseur_absent');
  let open: readonly ProviderSubscription[];
  try {
    open = org.stripe_customer_id === null ? [] : await provider.openSubscriptions(org.stripe_customer_id);
  } catch (error) {
    console.error(`Effacement : abonnements de ${org.id} illisibles`, error);
    return defer('annulation_impossible');
  }
  const blocking = open.find((s) => !providerAllowsPurge(s, reason, now));
  if (blocking !== undefined) {
    // Paiement en cours chez le fournisseur : il aboutit ou expire, la passe suivante tranchera.
    if (blocking.status === 'incomplete') return false;
    if (reason === 'demande' && !blocking.cancelAtPeriodEnd) await liftOrgClosure(trx, org.id, orgStatusForSubscription(blocking.status), now);
    return defer('abonnement_actif');
  }
  try {
    for (const id of new Set([...open.map((s) => s.id), ...(localSubscriptionId === null ? [] : [localSubscriptionId])])) await provider.cancelSubscription(id);
  } catch (error) {
    console.error(`Effacement : annulation de l'abonnement de ${org.id} impossible`, error);
    return defer('annulation_impossible');
  }
  return true;
}

/** Une organisation, sous verrou : programmation, préavis, puis suppression à la date. */
async function processOrg(trx: Tx, orgId: string, now: Date, provider: BillingProvider | null, report: { notices: number; orgs: string[]; keys: string[]; failed: string[] }): Promise<void> {
  const org = await trx
    .selectFrom('organizations')
    .select(['id', 'name', 'status', 'trial_ends_at', 'erasure_due_at', 'erasure_reason', 'erasure_notices', 'stripe_customer_id', 'payment_pending_until'])
    .where('id', '=', orgId)
    .forUpdate()
    .executeTakeFirst();
  if (org === undefined) return;

  let dueAt = org.erasure_due_at;
  let reason = org.erasure_reason as ErasureReason | null;
  let sent: readonly string[] = org.erasure_notices;
  const sub = await trx.selectFrom('subscriptions').select(['status', 'current_period_end', 'past_due_since', 'cancel_at_period_end', 'stripe_subscription_id']).where('org_id', '=', orgId).executeTakeFirst();
  const facts = sub === undefined ? null : { status: sub.status, cancelAtPeriodEnd: sub.cancel_at_period_end, currentPeriodEnd: sub.current_period_end };

  if (reason === 'demande') {
    // Le client paie de nouveau : la fermeture tombe, quel que soit le chemin par lequel c'est arrivé.
    if (subscriptionContinues(facts)) {
      await liftOrgClosure(trx, orgId, orgStatusForSubscription(facts?.status ?? 'active'), now);
      return;
    }
    // Période déjà payée : la suppression attend sa fin, avec un nouveau préavis.
    const paidUntil = subscriptionRunsUntil(facts, now);
    if (paidUntil !== null && dueAt !== null && dueAt.getTime() < paidUntil.getTime()) {
      dueAt = paidUntil;
      sent = [];
      await trx.updateTable('organizations').set({ erasure_due_at: dueAt, erasure_notices: [], erasure_last_notice_at: null }).where('id', '=', orgId).execute();
    }
  } else {
    const rule = retentionRule(
      {
        orgStatus: org.status,
        trialEndsAt: org.trial_ends_at,
        editorSuspended: await isOrgSuspended(trx, orgId),
        subscription: sub === undefined ? null : { status: sub.status, currentPeriodEnd: sub.current_period_end, pastDueSince: sub.past_due_since },
      },
      now,
    );
    if (rule === null) {
      // Réabonné, réglé ou suspendu par l'éditeur : plus rien n'est programmé.
      if (dueAt !== null) await trx.updateTable('organizations').set({ erasure_due_at: null, erasure_reason: null, erasure_notices: [], erasure_last_notice_at: null }).where('id', '=', orgId).execute();
      return;
    }
    if (dueAt === null || rule.dueAt.getTime() > dueAt.getTime()) {
      // Première programmation, ou date repoussée : toujours au moins 30 jours de préavis.
      dueAt = later(rule.dueAt, inDays(now, ERASURE_NOTICE_STEPS[0].days));
      reason = rule.reason;
      sent = [];
      await trx.updateTable('organizations').set({ erasure_due_at: dueAt, erasure_reason: reason, erasure_notices: [], erasure_last_notice_at: null }).where('id', '=', orgId).execute();
    } else if (rule.reason !== reason) {
      // Le motif change, la date annoncée ne se rapproche jamais.
      reason = rule.reason;
      await trx.updateTable('organizations').set({ erasure_reason: reason }).where('id', '=', orgId).execute();
    }
  }
  if (dueAt === null || reason === null) return;

  const step = dueNotice(dueAt, sent, now);
  if (step !== null) {
    // Le dernier avertissement précède toujours la suppression d'au moins 24 h.
    if (step.key === FINAL_STEP) dueAt = later(dueAt, inDays(now, 1));
    sent = noticesThrough(step, sent);
    await trx.updateTable('organizations').set({ erasure_due_at: dueAt, erasure_notices: [...sent], erasure_last_notice_at: now }).where('id', '=', orgId).execute();
    await enqueueNotice(trx, await orgRecipients(trx, orgId), await firstWorkspace(trx, orgId), { scope: 'organisation', name: org.name, reason, dueAt, step: step.key }, now);
    report.notices += 1;
    return;
  }
  if (dueAt.getTime() > now.getTime() || !sent.includes(FINAL_STEP)) return;
  // Un paiement commencé retient la suppression jusqu'à son issue.
  if (org.payment_pending_until !== null && org.payment_pending_until.getTime() > now.getTime()) return;
  const localSubscription = sub?.stripe_subscription_id != null && sub.status !== 'canceled' ? sub.stripe_subscription_id : null;
  if (!(await settleSubscriptionsBeforePurge(trx, org, localSubscription, reason, provider, now, report))) return;
  report.keys.push(...(await purgeOrg(trx, orgId, now)));
  report.orgs.push(orgId);
}

async function processWorkspace(trx: Tx, workspaceId: string, now: Date, report: { notices: number; workspaces: string[]; keys: string[] }): Promise<void> {
  const ws = await trx.selectFrom('workspaces').select(['id', 'org_id', 'name', 'deletion_due_at', 'deletion_notices']).where('id', '=', workspaceId).forUpdate().executeTakeFirst();
  if (ws === undefined || ws.deletion_due_at === null) return;
  let dueAt = ws.deletion_due_at;
  const step = dueNotice(dueAt, ws.deletion_notices, now);
  if (step !== null) {
    if (step.key === FINAL_STEP) dueAt = later(dueAt, inDays(now, 1));
    await trx.updateTable('workspaces').set({ deletion_due_at: dueAt, deletion_notices: noticesThrough(step, ws.deletion_notices) }).where('id', '=', workspaceId).execute();
    await enqueueNotice(trx, await orgRecipients(trx, ws.org_id), workspaceId, { scope: 'espace', name: ws.name, reason: 'demande', dueAt, step: step.key }, now);
    report.notices += 1;
    return;
  }
  if (dueAt.getTime() > now.getTime() || !ws.deletion_notices.includes(FINAL_STEP)) return;
  report.keys.push(...(await purgeWorkspace(trx, workspaceId, now)));
  report.workspaces.push(workspaceId);
}

async function processUser(trx: Tx, userId: string, now: Date, report: { notices: number; users: string[]; keys: string[] }): Promise<void> {
  const user = await trx.selectFrom('users').select(['id', 'email', 'full_name', 'deletion_due_at', 'deletion_notices']).where('id', '=', userId).forUpdate().executeTakeFirst();
  if (user === undefined || user.deletion_due_at === null) return;
  let dueAt = user.deletion_due_at;
  const step = dueNotice(dueAt, user.deletion_notices, now);
  if (step !== null) {
    if (step.key === FINAL_STEP) dueAt = later(dueAt, inDays(now, 1));
    await trx.updateTable('users').set({ deletion_due_at: dueAt, deletion_notices: noticesThrough(step, user.deletion_notices) }).where('id', '=', userId).execute();
    await enqueueNotice(trx, [userId], null, { scope: 'compte', name: user.full_name ?? user.email, reason: 'demande', dueAt, step: step.key }, now);
    report.notices += 1;
    return;
  }
  if (dueAt.getTime() > now.getTime() || !user.deletion_notices.includes(FINAL_STEP)) return;
  // Redevenue seule propriétaire entre-temps : on ne laisse pas une organisation sans propriétaire.
  if ((await blockingOrgs(trx, userId)).length > 0) return;
  report.keys.push(...(await eraseUser(trx, userId, now)));
  report.users.push(userId);
}

/**
 * Tâche de fond : programme les suppressions dues, envoie les préavis, supprime ce qui est
 * arrivé à échéance. Chaque cible est traitée dans sa propre transaction : un échec n'en
 * bloque pas une autre et ne laisse aucune suppression à moitié faite. Sans fournisseur de
 * paiement, une organisation qui a un client Stripe n'est pas supprimée.
 */
export async function runErasureTick(db: Database, now: Date, provider: BillingProvider | null = null): Promise<ErasureReport> {
  const report = { notices: 0, orgs: [] as string[], workspaces: [] as string[], users: [] as string[], keys: [] as string[], failed: [] as string[] };
  const failed: string[] = [];
  /** Une transaction par cible. Le compte rendu n'est gardé que si elle a été validée. */
  const each = async (id: string, work: (trx: Tx, partial: typeof report) => Promise<void>) => {
    const partial = { notices: 0, orgs: [] as string[], workspaces: [] as string[], users: [] as string[], keys: [] as string[], failed: [] as string[] };
    try {
      await asSystem(db, (trx) => work(trx, partial));
    } catch (error) {
      failed.push(id);
      console.error(`Effacement : échec pour ${id}`, error);
      return;
    }
    report.notices += partial.notices;
    report.orgs.push(...partial.orgs);
    report.workspaces.push(...partial.workspaces);
    report.users.push(...partial.users);
    report.keys.push(...partial.keys);
    failed.push(...partial.failed);
  };
  // Seules les organisations que la règle peut concerner : la tâche tourne toutes les heures.
  const orgs = await asSystem(db, (trx) =>
    trx
      .selectFrom('organizations as o')
      .leftJoin('subscriptions as s', 's.org_id', 'o.id')
      .select('o.id')
      .where((eb) =>
        eb.or([
          eb('o.erasure_due_at', 'is not', null),
          eb('s.status', '=', 'canceled'),
          eb.and([eb('o.status', '=', 'suspended'), eb('s.past_due_since', 'is not', null)]),
          eb.and([eb.or([eb('s.org_id', 'is', null), eb('s.status', '=', 'incomplete')]), eb('o.trial_ends_at', '<=', now)]),
        ]),
      )
      .execute(),
  );
  for (const org of orgs) await each(org.id, (trx, partial) => processOrg(trx, org.id, now, provider, partial));
  const workspaces = await asSystem(db, (trx) => trx.selectFrom('workspaces').select('id').where('deletion_due_at', 'is not', null).execute());
  for (const ws of workspaces) await each(ws.id, (trx, partial) => processWorkspace(trx, ws.id, now, partial));
  const users = await asSystem(db, (trx) => trx.selectFrom('users').select('id').where('deletion_due_at', 'is not', null).execute());
  for (const user of users) await each(user.id, (trx, partial) => processUser(trx, user.id, now, partial));
  return { notices: report.notices, purgedOrganizations: report.orgs, purgedWorkspaces: report.workspaces, purgedUsers: report.users, storageKeys: report.keys, failed };
}

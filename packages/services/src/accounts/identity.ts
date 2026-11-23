/**
 * Identité de la personne (droit de rectification) : son nom, son adresse e-mail, et la
 * transmission de la propriété d'une organisation.
 *
 * Une nouvelle adresse n'est prise en compte qu'après un clic depuis cette adresse : personne
 * ne peut s'attribuer la boîte d'un autre. L'ancienne adresse est prévenue, et les autres
 * sessions sont fermées.
 */
import { addMinutes } from '@posts-auto/core';
import { type Database, asSystem, asUser } from '@posts-auto/db';
import { sql } from 'kysely';
import { workspaceRole } from '../access.ts';
import { audit, cleanText } from '../audit.ts';
import { hashToken, newToken, normalizeEmail } from '../auth/auth.ts';
import { queueBillingEmail, queueBillingEmailsOfOwner } from '../billing/customer-email.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';

export const EMAIL_CHANGE_TTL_MINUTES = 60;
const EMAIL_CHANGES_PER_HOUR = 3;
export const FULL_NAME_MAX = 120;

export interface MyIdentity {
  readonly email: string;
  readonly fullName: string | null;
  /** Nouvelle adresse en attente de confirmation. */
  readonly pendingEmail: string | null;
}

export async function myIdentity(db: Database, userId: string, now: Date): Promise<MyIdentity> {
  return asSystem(db, async (trx) => {
    const user = await trx.selectFrom('users').select(['email', 'full_name']).where('id', '=', userId).executeTakeFirstOrThrow();
    const pending = await trx
      .selectFrom('email_change_requests')
      .select('new_email')
      .where('user_id', '=', userId)
      .where('used_at', 'is', null)
      .where('expires_at', '>', now)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    return { email: user.email, fullName: user.full_name, pendingEmail: pending?.new_email ?? null };
  });
}

export async function updateMyName(db: Database, userId: string, rawName: string): Promise<void> {
  const fullName = cleanText(rawName, FULL_NAME_MAX);
  if (fullName === null) throw new RefusedError('nom_requis_compte', 'Indiquez votre nom.');
  await asSystem(db, (trx) => trx.updateTable('users').set({ full_name: fullName }).where('id', '=', userId).execute());
}

export type EmailChangeRequest =
  | { readonly kind: 'send'; readonly email: string; readonly token: string }
  /** Adresse déjà prise : rien n'est envoyé, le message affiché reste le même (aucune énumération). */
  | { readonly kind: 'silent' };

export async function requestEmailChange(db: Database, userId: string, rawEmail: string, now: Date): Promise<EmailChangeRequest> {
  const email = normalizeEmail(rawEmail);
  if (email === null) throw new RefusedError('email_invalide', 'Adresse e-mail invalide.');
  return asSystem(db, async (trx) => {
    const user = await trx.selectFrom('users').select('email').where('id', '=', userId).executeTakeFirstOrThrow();
    if (user.email.toLowerCase() === email) throw new RefusedError('email_identique', 'C’est déjà votre adresse.');
    const recent = await trx
      .selectFrom('email_change_requests')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('user_id', '=', userId)
      .where('created_at', '>', addMinutes(now, -60))
      .executeTakeFirstOrThrow();
    if (recent.n >= EMAIL_CHANGES_PER_HOUR) throw new RefusedError('trop', 'Trop de demandes : réessayez dans une heure.');
    const taken = await trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirst();
    if (taken !== undefined) return { kind: 'silent' };
    const token = newToken();
    await trx.updateTable('email_change_requests').set({ used_at: now }).where('user_id', '=', userId).where('used_at', 'is', null).execute();
    await trx
      .insertInto('email_change_requests')
      .values({ token_hash: hashToken(token), user_id: userId, new_email: email, expires_at: addMinutes(now, EMAIL_CHANGE_TTL_MINUTES), created_at: now })
      .execute();
    return { kind: 'send', email, token };
  });
}

/** Adresse à confirmer, pour la page d'arrivée du lien (rien n'est consommé à l'ouverture). */
export async function pendingEmailChange(db: Database, token: string, now: Date): Promise<string | null> {
  const row = await asSystem(db, (trx) =>
    trx.selectFrom('email_change_requests').select('new_email').where('token_hash', '=', hashToken(token)).where('used_at', 'is', null).where('expires_at', '>', now).executeTakeFirst(),
  );
  return row?.new_email ?? null;
}

/** Applique le changement ; renvoie l'ancienne adresse, à prévenir. Toutes les sessions sont fermées. */
export async function confirmEmailChange(db: Database, token: string, now: Date): Promise<{ readonly userId: string; readonly oldEmail: string; readonly newEmail: string } | null> {
  return asSystem(db, async (trx) => {
    const request = await trx
      .updateTable('email_change_requests')
      .set({ used_at: now })
      .where('token_hash', '=', hashToken(token))
      .where('used_at', 'is', null)
      .where('expires_at', '>', now)
      .returning(['user_id', 'new_email'])
      .executeTakeFirst();
    if (request === undefined) return null;
    const taken = await trx.selectFrom('users').select('id').where('email', '=', request.new_email).executeTakeFirst();
    if (taken !== undefined) return null;
    const user = await trx.selectFrom('users').select('email').where('id', '=', request.user_id).forUpdate().executeTakeFirstOrThrow();
    await trx.updateTable('users').set({ email: request.new_email }).where('id', '=', request.user_id).execute();
    await trx.updateTable('sessions').set({ revoked_at: now }).where('user_id', '=', request.user_id).where('revoked_at', 'is', null).execute();
    await queueBillingEmailsOfOwner(trx, request.user_id);
    return { userId: request.user_id, oldEmail: user.email, newEmail: request.new_email };
  });
}

export interface OwnershipCandidate {
  readonly userId: string;
  readonly name: string;
}

/** Personnes à qui transmettre la propriété : les administrateurs des espaces de l'organisation. */
export async function ownershipCandidates(db: Database, userId: string, workspaceId: string): Promise<OwnershipCandidate[]> {
  const orgId = await requireOwnerOrg(db, userId, workspaceId);
  return asSystem(db, async (trx) => {
    const rows = await trx
      .selectFrom('workspace_members as m')
      .innerJoin('workspaces as w', 'w.id', 'm.workspace_id')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select(['u.id', 'u.email', 'u.full_name'])
      .distinct()
      .where('w.org_id', '=', orgId)
      .where('m.role', '=', 'admin')
      .where('u.id', '<>', userId)
      .where('u.deletion_due_at', 'is', null)
      .execute();
    return rows.map((r) => ({ userId: r.id, name: r.full_name ?? r.email })).sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  });
}

async function requireOwnerOrg(db: Database, userId: string, workspaceId: string): Promise<string> {
  return asUser(db, userId, async (trx) => {
    const role = await workspaceRole(trx, userId, workspaceId);
    if (role === null) throw new NotFoundError('Espace');
    if (role !== 'owner') throw new ForbiddenError('manageOrganization');
    return (await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow()).org_id;
  });
}

/**
 * Transmet la propriété à un administrateur d'un espace de l'organisation. L'ancien propriétaire
 * reste administrateur de chaque espace : personne ne perd l'accès à l'occasion du changement.
 */
export async function transferOwnership(db: Database, userId: string, workspaceId: string, newOwnerId: string, now: Date): Promise<void> {
  const orgId = await requireOwnerOrg(db, userId, workspaceId);
  if (newOwnerId === userId) throw new RefusedError('proprietaire_identique', 'Vous êtes déjà propriétaire.');
  await asSystem(db, async (trx) => {
    await trx.selectFrom('organizations').select('id').where('id', '=', orgId).forUpdate().executeTakeFirstOrThrow();
    const stillOwner = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', orgId).where('user_id', '=', userId).where('role', '=', 'owner').executeTakeFirst();
    if (stillOwner === undefined) throw new ForbiddenError('manageOrganization');
    const candidate = await trx
      .selectFrom('workspace_members as m')
      .innerJoin('workspaces as w', 'w.id', 'm.workspace_id')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select('m.user_id')
      .where('w.org_id', '=', orgId)
      .where('m.user_id', '=', newOwnerId)
      .where('m.role', '=', 'admin')
      .where('u.deletion_due_at', 'is', null)
      .executeTakeFirst();
    if (candidate === undefined) throw new RefusedError('proprietaire_invalide', 'Choisissez un administrateur d’un espace de l’organisation.');

    const spaces = await trx.selectFrom('workspaces').select('id').where('org_id', '=', orgId).execute();
    await trx
      .insertInto('workspace_members')
      .values(spaces.map((space) => ({ workspace_id: space.id, user_id: userId, role: 'admin', created_at: now })))
      .onConflict((oc) => oc.columns(['workspace_id', 'user_id']).doUpdateSet({ role: 'admin' }))
      .execute();
    await trx.updateTable('org_members').set({ role: 'member' }).where('org_id', '=', orgId).where('user_id', '=', userId).execute();
    await trx
      .insertInto('org_members')
      .values({ org_id: orgId, user_id: newOwnerId, role: 'owner', created_at: now })
      .onConflict((oc) => oc.columns(['org_id', 'user_id']).doUpdateSet({ role: 'owner' }))
      .execute();
    await queueBillingEmail(trx, orgId);
    await audit(trx, { workspaceId, actorUserId: userId, action: 'organisation.propriete_transmise', entity: 'organization', entityId: orgId, details: { to: newOwnerId }, at: now });
  });
}

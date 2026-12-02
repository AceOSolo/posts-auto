/**
 * Gestion d'un espace par ses administrateurs (matrice 3.3) : invitation des membres
 * (ONB-07), rôles, validateurs délégués (ROL-01), mise en pause d'un compte (LNK-07, utile
 * à la bascule compte par compte RÈG-21).
 *
 * Droits vérifiés sous l'identité de la personne ; la création d'un utilisateur, réservée
 * au système, se fait ensuite en contexte système.
 */
import { randomBytes } from 'node:crypto';
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { sql } from 'kysely';
import { type TokenEncryptor, stopAccountInTx } from '../accounts/accounts.ts';
import { connectionApproval, grantConnection, requestConnectionApproval, spendConnectionApproval } from '../accounts/connection-approval.ts';
import { normalizeEmail } from '../auth/auth.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { once } from '../guards.ts';
import { checkPublicUrl } from '../net/safe-fetch.ts';
import { workspaceManagers } from '../posts/revalidation.ts';

export type MemberRole = 'admin' | 'editor' | 'contributor' | 'viewer';
export const MEMBER_ROLES: readonly MemberRole[] = ['admin', 'editor', 'contributor', 'viewer'];

/** Propriétaire de l'organisation ou administrateur de l'espace ? (lu sous RLS) */
async function isManager(trx: Tx, userId: string, workspaceId: string): Promise<boolean> {
  const workspace = await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirst();
  if (workspace === undefined) throw new NotFoundError('Espace');
  const member = await trx
    .selectFrom('workspace_members')
    .select('role')
    .where('workspace_id', '=', workspaceId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (member?.role === 'admin') return true;
  const owner = await trx
    .selectFrom('org_members')
    .select('role')
    .where('org_id', '=', workspace.org_id)
    .where('user_id', '=', userId)
    .where('role', '=', 'owner')
    .executeTakeFirst();
  return owner !== undefined;
}

async function requireManager(db: Database, userId: string, workspaceId: string, action: string): Promise<string> {
  return asUser(db, userId, async (trx) => {
    if (!(await isManager(trx, userId, workspaceId))) throw new ForbiddenError(action);
    const workspace = await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow();
    return workspace.org_id;
  });
}

async function audit(trx: Tx, orgId: string, workspaceId: string, actor: string, action: string, entity: string, entityId: string, details: Record<string, unknown>, at: Date) {
  await trx
    .insertInto('audit_log')
    .values({ org_id: orgId, workspace_id: workspaceId, actor_user_id: actor, actor_kind: 'user', action, entity, entity_id: entityId, details: JSON.stringify(details), at })
    .execute();
}

export interface Member {
  readonly userId: string;
  readonly email: string;
  readonly fullName: string | null;
  readonly role: MemberRole;
  readonly lastLoginAt: Date | null;
  /** Invitée et jamais connectée : l'invitation peut être renvoyée. */
  readonly invitationPending: boolean;
}

export async function listMembers(db: Database, userId: string, workspaceId: string): Promise<{ members: Member[]; canManage: boolean }> {
  return asUser(db, userId, async (trx) => {
    const canManage = await isManager(trx, userId, workspaceId);
    const rows = await trx
      .selectFrom('workspace_members as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select(['m.user_id', 'u.email', 'u.full_name', 'm.role', 'u.last_login_at'])
      .where('m.workspace_id', '=', workspaceId)
      .orderBy('u.full_name')
      .execute();
    return {
      canManage,
      members: rows.map((row) => ({ userId: row.user_id, email: row.email, fullName: row.full_name, role: row.role as MemberRole, lastLoginAt: row.last_login_at, invitationPending: row.last_login_at === null })),
    };
  });
}

export interface InvitationInput {
  readonly email: string;
  readonly fullName?: string;
  readonly role: MemberRole;
  /** Jeton du formulaire : un double clic n'invite et n'écrit qu'une fois (X2-08). */
  readonly submission?: string | null;
}

export interface Invited {
  readonly userId: string;
  readonly email: string;
  readonly alreadyMember: boolean;
  /** Même envoi reçu deux fois : le premier a déjà tout fait, aucun e-mail à renvoyer. */
  readonly repeated: boolean;
}

/**
 * ONB-07 : invite une personne dans l'espace. Crée son utilisateur s'il n'existe pas ;
 * l'application lui envoie ensuite un lien de connexion.
 */
export async function inviteMember(
  db: Database,
  userId: string,
  workspaceId: string,
  input: InvitationInput,
  now: Date,
): Promise<Invited> {
  const email = normalizeEmail(input.email);
  if (email === null) throw new RefusedError('email_invalide', 'Adresse e-mail invalide.');
  if (!MEMBER_ROLES.includes(input.role)) throw new RefusedError('role_invalide', 'Rôle inconnu.');
  const orgId = await requireManager(db, userId, workspaceId, 'invite');
  const fullName = input.fullName?.trim() || null;

  return asSystem(db, async (trx) => {
    let repeated = true;
    const result = await once(trx, { id: userId }, 'invitation', input.submission, { workspaceId, email }, now, async () => {
      repeated = false;
      const user = await trx
        .insertInto('users')
        .values({ email, full_name: fullName })
        .onConflict((oc) => oc.column('email').doUpdateSet((eb) => ({ full_name: eb.fn.coalesce('users.full_name', eb.val(fullName)) })))
        .returning('id')
        .executeTakeFirstOrThrow();
      const existing = await trx
        .selectFrom('workspace_members')
        .select('role')
        .where('workspace_id', '=', workspaceId)
        .where('user_id', '=', user.id)
        .executeTakeFirst();
      if (existing === undefined) {
        await trx.insertInto('workspace_members').values({ workspace_id: workspaceId, user_id: user.id, role: input.role }).execute();
      }
      await audit(trx, orgId, workspaceId, userId, 'membre.invite', 'user', user.id, { role: input.role, alreadyMember: existing !== undefined }, now);
      return JSON.stringify({ userId: user.id, alreadyMember: existing !== undefined });
    });
    if (result === '') {
      const known = await trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow();
      return { userId: known.id, email, alreadyMember: true, repeated };
    }
    const first = JSON.parse(result) as { userId: string; alreadyMember: boolean };
    return { ...first, email, repeated };
  });
}

/** Un même formulaire reçu deux fois n'agit qu'une fois (renvoi d'une invitation, X2-08). */
export async function firstSubmission(db: Database, userId: string, scope: string, token: string | null, payload: unknown, now: Date): Promise<boolean> {
  return asSystem(db, async (trx) => {
    let first = false;
    await once(trx, { id: userId }, scope, token, payload, now, async () => {
      first = true;
      return 'fait';
    });
    return first;
  });
}

/**
 * X2-05 : dans l'espace d'un client, on invite la personne à connecter son propre profil. Invitée
 * par le propriétaire, elle a son accord ; invitée par un collaborateur, le propriétaire est
 * prévenu et décide (X2-03).
 */
export async function inviteToConnect(
  db: Database,
  userId: string,
  workspaceId: string,
  input: { readonly email: string; readonly fullName?: string; readonly submission?: string | null },
  now: Date,
): Promise<Invited> {
  const email = normalizeEmail(input.email);
  if (email === null) throw new RefusedError('email_invalide', 'Adresse e-mail invalide.');
  const self = await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', userId).executeTakeFirstOrThrow());
  if (normalizeEmail(self.email) === email) throw new RefusedError('invitation_soi_meme', 'Indiquez l’adresse de la personne dont le profil publiera, et non la vôtre.');
  const invited = await inviteMember(db, userId, workspaceId, { email, ...(input.fullName !== undefined && { fullName: input.fullName }), role: 'contributor', submission: input.submission ?? null }, now);
  if (invited.repeated) return invited;
  const member = await asSystem(db, (trx) => trx.selectFrom('workspace_members').select('role').where('workspace_id', '=', workspaceId).where('user_id', '=', invited.userId).executeTakeFirstOrThrow());
  if (member.role === 'viewer') throw new RefusedError('lecteur_sans_connexion', 'Cette personne est lectrice de l’espace : changez d’abord son rôle dans Membres.');
  const isOwner = await asUser(db, userId, async (trx) => {
    const workspace = await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow();
    return (await trx.selectFrom('org_members').select('user_id').where('org_id', '=', workspace.org_id).where('user_id', '=', userId).where('role', '=', 'owner').executeTakeFirst()) !== undefined;
  });
  if (isOwner) {
    await asSystem(db, (trx) => grantConnection(trx, workspaceId, invited.userId, userId, now));
    return invited;
  }
  // Pendant l'essai, rien n'est facturé : la demande est notée, le propriétaire n'a rien à décider.
  await asSystem(db, (trx) =>
    trx
      .updateTable('workspace_members')
      .set((eb) => ({ connection_requested_at: eb.fn.coalesce('connection_requested_at', eb.val(now)) }))
      .where('workspace_id', '=', workspaceId)
      .where('user_id', '=', invited.userId)
      .execute(),
  );
  if ((await connectionApproval(db, invited.userId, workspaceId)).required) await requestConnectionApproval(db, invited.userId, workspaceId, now);
  return invited;
}

/** Le dernier administrateur d'un espace ne peut pas perdre son rôle (sauf par le propriétaire). */
async function adminCount(trx: Tx, workspaceId: string): Promise<number> {
  const row = await trx
    .selectFrom('workspace_members')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('workspace_id', '=', workspaceId)
    .where('role', '=', 'admin')
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

export async function changeMemberRole(db: Database, userId: string, workspaceId: string, memberId: string, role: MemberRole, now: Date): Promise<void> {
  if (!MEMBER_ROLES.includes(role)) throw new RefusedError('role_invalide', 'Rôle inconnu.');
  const orgId = await requireManager(db, userId, workspaceId, 'changeRole');
  let orphaned: { readonly id: string; readonly name: string }[] = [];
  await asUser(db, userId, async (trx) => {
    const current = await trx
      .selectFrom('workspace_members')
      .select('role')
      .where('workspace_id', '=', workspaceId)
      .where('user_id', '=', memberId)
      .forUpdate()
      .executeTakeFirst();
    if (current === undefined) throw new NotFoundError('Membre');
    if (current.role === 'admin' && role !== 'admin' && (await adminCount(trx, workspaceId)) <= 1) {
      throw new RefusedError('dernier_admin', 'L’espace doit garder au moins un administrateur.');
    }
    orphaned = role === 'viewer' ? await accountsOnlyValidatedBy(trx, workspaceId, memberId) : [];
    await trx.updateTable('workspace_members').set({ role }).where('workspace_id', '=', workspaceId).where('user_id', '=', memberId).execute();
    // Matrice 3.3 : un lecteur ne valide pas ; ses délégations tombent avec le changement de rôle.
    if (role === 'viewer') await trx.deleteFrom('account_delegates').where('workspace_id', '=', workspaceId).where('user_id', '=', memberId).execute();
    await audit(trx, orgId, workspaceId, userId, 'membre.role', 'user', memberId, { from: current.role, to: role }, now);
  });
  await asSystem(db, (trx) => alertNoValidator(trx, workspaceId, orphaned));
}

export interface MemberRemoval {
  /** Profils LinkedIn de la personne déconnectés de l'espace. */
  readonly disconnected: number;
  /** Posts non partis sortis du circuit. */
  readonly withdrawn: number;
  /** Comptes qui n'auraient plus personne pour valider leurs posts. */
  readonly withoutValidator: readonly string[];
}

/**
 * Comptes actifs sans titulaire dont `memberId` est le seul validateur : le retirer les laisse
 * sans personne pour décider.
 */
async function accountsOnlyValidatedBy(trx: Tx, workspaceId: string, memberId: string): Promise<{ readonly id: string; readonly name: string }[]> {
  const rows = await trx
    .selectFrom('social_accounts as a')
    .innerJoin('account_delegates as d', 'd.account_id', 'a.id')
    .select(['a.id', 'a.display_name'])
    .where('a.workspace_id', '=', workspaceId)
    .where('a.holder_user_id', 'is', null)
    .where('a.status', '<>', 'revoked')
    .where('d.user_id', '=', memberId)
    .where(({ exists, not, selectFrom }) => not(exists(selectFrom('account_delegates as other').select('other.user_id').whereRef('other.account_id', '=', 'a.id').where('other.user_id', '<>', memberId))))
    .execute();
  return rows.map((row) => ({ id: row.id, name: row.display_name ?? 'Compte LinkedIn' }));
}

/** Plus personne ne valide ces comptes : les administrateurs le savent et savent où agir. */
async function alertNoValidator(trx: Tx, workspaceId: string, accounts: readonly { readonly id: string; readonly name: string }[]): Promise<void> {
  if (accounts.length === 0) return;
  const managers = await workspaceManagers(trx, workspaceId);
  if (managers.length === 0) return;
  await trx
    .insertInto('notifications')
    .values(
      accounts.flatMap((account) =>
        managers.flatMap((userId) =>
          (['email', 'in_app'] as const).map((channel) => ({ user_id: userId, workspace_id: workspaceId, kind: 'compte_sans_validateur', channel, payload: JSON.stringify({ accountId: account.id, accountName: account.name, workspaceId }) })),
        ),
      ),
    )
    .execute();
}

const LEFT_WORKSPACE = 'Titulaire retiré de l’espace';

/** Ce qu'un retrait va couper, pour l'annoncer avant de confirmer. */
export async function memberRemovalImpact(db: Database, userId: string, workspaceId: string, memberId: string): Promise<MemberRemoval> {
  await requireManager(db, userId, workspaceId, 'removeMember');
  return asSystem(db, async (trx) => {
    const withoutValidator = (await accountsOnlyValidatedBy(trx, workspaceId, memberId)).map((account) => account.name);
    const accounts = await trx
      .selectFrom('social_accounts')
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .where('holder_user_id', '=', memberId)
      .where('kind', '=', 'profile')
      .where('status', '<>', 'revoked')
      .execute();
    if (accounts.length === 0) return { disconnected: 0, withdrawn: 0, withoutValidator };
    const posts = await trx
      .selectFrom('posts')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('account_id', 'in', accounts.map((a) => a.id))
      .where('status', 'in', ['brouillon', 'a_valider', 'modif', 'refuse', 'valide'])
      .executeTakeFirstOrThrow();
    return { disconnected: accounts.length, withdrawn: Number(posts.n), withoutValidator };
  });
}

/**
 * Retire une personne de l'espace. Dans la même transaction : ses délégations tombent, ses
 * profils LinkedIn de cet espace sont déconnectés (jeton supprimé) et leurs posts non partis
 * sortent du circuit : rien ne part plus sur le profil de quelqu'un qui a quitté l'espace.
 */
export async function removeMember(db: Database, userId: string, workspaceId: string, memberId: string, now: Date): Promise<MemberRemoval> {
  const orgId = await requireManager(db, userId, workspaceId, 'removeMember');
  return asSystem(db, async (trx) => {
    const current = await trx.selectFrom('workspace_members').select('role').where('workspace_id', '=', workspaceId).where('user_id', '=', memberId).forUpdate().executeTakeFirst();
    if (current === undefined) throw new NotFoundError('Membre');
    if (current.role === 'admin' && (await adminCount(trx, workspaceId)) <= 1) {
      throw new RefusedError('dernier_admin', 'L’espace doit garder au moins un administrateur.');
    }
    // Le propriétaire de l'organisation garde ses droits sur l'espace, donc ses profils.
    const stillOwner = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', orgId).where('user_id', '=', memberId).where('role', '=', 'owner').executeTakeFirst();
    let disconnected = 0;
    let withdrawn = 0;
    if (stillOwner === undefined) {
      const held = await trx.selectFrom('social_accounts').select(['id', 'kind', 'status']).where('workspace_id', '=', workspaceId).where('holder_user_id', '=', memberId).forUpdate().execute();
      for (const account of held) {
        if (account.kind === 'profile' && account.status !== 'revoked') {
          withdrawn += await stopAccountInTx(trx, workspaceId, account.id, LEFT_WORKSPACE, now);
          disconnected += 1;
        }
        await trx.updateTable('social_accounts').set({ holder_user_id: null }).where('id', '=', account.id).execute();
      }
    }
    const orphaned = await accountsOnlyValidatedBy(trx, workspaceId, memberId);
    await trx.deleteFrom('account_delegates').where('workspace_id', '=', workspaceId).where('user_id', '=', memberId).execute();
    await trx.deleteFrom('workspace_members').where('workspace_id', '=', workspaceId).where('user_id', '=', memberId).execute();
    await audit(trx, orgId, workspaceId, userId, 'membre.retire', 'user', memberId, { role: current.role, disconnected, withdrawn }, now);
    await alertNoValidator(trx, workspaceId, orphaned);
    return { disconnected, withdrawn, withoutValidator: orphaned.map((account) => account.name) };
  });
}

/** Personne encore jamais connectée : adresse à laquelle renvoyer l'invitation. */
export async function invitationTarget(db: Database, userId: string, workspaceId: string, memberId: string): Promise<{ readonly email: string; readonly fullName: string | null; readonly role: string }> {
  await requireManager(db, userId, workspaceId, 'invite');
  return asSystem(db, async (trx) => {
    const row = await trx
      .selectFrom('workspace_members as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select(['u.email', 'u.full_name', 'u.last_login_at', 'm.role'])
      .where('m.workspace_id', '=', workspaceId)
      .where('m.user_id', '=', memberId)
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundError('Membre');
    if (row.last_login_at !== null) throw new RefusedError('invitation_inutile', 'Cette personne s’est déjà connectée.');
    return { email: row.email, fullName: row.full_name, role: row.role };
  });
}

/** Une demande de reconnexion par compte et par jour, au plus. */
const RECONNECT_REQUEST_HOURS = 24;

/**
 * Compte d'un collègue à reconnecter : seul le titulaire peut le faire. Un administrateur
 * le lui demande ; il reçoit une notification et un e-mail avec le lien vers ses comptes.
 */
export async function askHolderToReconnect(db: Database, userId: string, accountId: string, now: Date): Promise<void> {
  const account = await asUser(db, userId, async (trx) => {
    const row = await trx.selectFrom('social_accounts').select(['workspace_id', 'holder_user_id', 'display_name', 'kind']).where('id', '=', accountId).executeTakeFirst();
    if (row === undefined) throw new NotFoundError('Compte');
    if (!(await isManager(trx, userId, row.workspace_id))) throw new ForbiddenError('askReconnect');
    return row;
  });
  if (account.holder_user_id === null || account.holder_user_id === userId) throw new RefusedError('reconnexion_sans_titulaire', 'Ce compte n’a pas d’autre titulaire à prévenir.');
  const holderId = account.holder_user_id;
  await asSystem(db, async (trx) => {
    const since = new Date(now.getTime() - RECONNECT_REQUEST_HOURS * 3_600_000);
    const recent = await trx
      .selectFrom('notifications')
      .select('id')
      .where('user_id', '=', holderId)
      .where('workspace_id', '=', account.workspace_id)
      .where('kind', '=', 'connexion_expiree')
      .where('created_at', '>', since)
      .where(sql<boolean>`payload ->> 'accountId' = ${accountId}`)
      .executeTakeFirst();
    if (recent !== undefined) throw new RefusedError('reconnexion_deja_demandee', 'La personne a déjà été prévenue aujourd’hui.');
    const payload = JSON.stringify({ accountId, accountName: account.display_name ?? 'votre profil LinkedIn', workspaceId: account.workspace_id, requested: true });
    await trx
      .insertInto('notifications')
      .values([
        { user_id: holderId, workspace_id: account.workspace_id, kind: 'connexion_expiree', channel: 'email', payload, created_at: now },
        { user_id: holderId, workspace_id: account.workspace_id, kind: 'connexion_expiree', channel: 'in_app', payload, created_at: now },
      ])
      .execute();
    const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', account.workspace_id).executeTakeFirstOrThrow();
    await audit(trx, ws.org_id, account.workspace_id, userId, 'compte.reconnexion_demandee', 'social_account', accountId, {}, now);
  });
}

/** ROL-01 : l'administrateur choisit qui peut valider à la place du titulaire. */
export async function setDelegates(db: Database, userId: string, accountId: string, delegateIds: readonly string[], now: Date): Promise<void> {
  const unique = [...new Set(delegateIds)];
  const emptied = await asUser(db, userId, async (trx) => {
    const account = await trx.selectFrom('social_accounts').select(['workspace_id', 'holder_user_id', 'display_name', 'status']).where('id', '=', accountId).executeTakeFirst();
    if (account === undefined) throw new NotFoundError('Compte');
    if (!(await isManager(trx, userId, account.workspace_id))) throw new ForbiddenError('setDelegates');
    if (unique.length > 0) {
      const members = await trx
        .selectFrom('workspace_members')
        .select(['user_id', 'role'])
        .where('workspace_id', '=', account.workspace_id)
        .where('user_id', 'in', unique)
        .execute();
      if (members.length !== unique.length) throw new RefusedError('delegue_hors_espace', 'Un délégué doit être membre de l’espace.');
      // Matrice 3.3 : un lecteur consulte, il ne valide pas.
      if (members.some((m) => m.role === 'viewer' && m.user_id !== account.holder_user_id)) throw new RefusedError('delegue_lecteur', 'Un lecteur ne peut pas valider de posts.');
    }
    const delegates = unique.filter((id) => id !== account.holder_user_id); // le titulaire n'a pas besoin d'être son propre délégué
    const before = await trx.selectFrom('account_delegates').select('user_id').where('account_id', '=', accountId).execute();
    await trx.deleteFrom('account_delegates').where('account_id', '=', accountId).execute();
    if (delegates.length > 0) {
      await trx.insertInto('account_delegates').values(delegates.map((id) => ({ account_id: accountId, workspace_id: account.workspace_id, user_id: id }))).execute();
    }
    const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', account.workspace_id).executeTakeFirstOrThrow();
    await audit(trx, ws.org_id, account.workspace_id, userId, 'compte.delegues', 'social_account', accountId, { delegates }, now);
    const lastRemoved = account.holder_user_id === null && account.status !== 'revoked' && before.length > 0 && delegates.length === 0;
    return lastRemoved ? { workspaceId: account.workspace_id, name: account.display_name ?? 'Compte LinkedIn' } : null;
  });
  if (emptied !== null) await asSystem(db, (trx) => alertNoValidator(trx, emptied.workspaceId, [{ id: accountId, name: emptied.name }]));
}

export async function listDelegates(db: Database, userId: string, accountId: string): Promise<string[]> {
  return asUser(db, userId, async (trx) => {
    const rows = await trx.selectFrom('account_delegates').select('user_id').where('account_id', '=', accountId).execute();
    return rows.map((row) => row.user_id);
  });
}

/**
 * LNK-07 : pause d'un compte sans le déconnecter (plus de publication) ; reprise. Sert aussi
 * à la bascule depuis l'outil actuel (RÈG-21) : un compte reste en pause tant que l'ancien
 * système publie pour lui.
 */
export async function setAccountPaused(db: Database, userId: string, accountId: string, paused: boolean, now: Date): Promise<'paused' | 'connected' | 'expired'> {
  const account = await asUser(db, userId, async (trx) => {
    const row = await trx.selectFrom('social_accounts').select(['workspace_id', 'status']).where('id', '=', accountId).executeTakeFirst();
    if (row === undefined) throw new NotFoundError('Compte');
    if (!(await isManager(trx, userId, row.workspace_id))) throw new ForbiddenError('pause');
    if (row.status === 'revoked') throw new RefusedError('compte_revoque', 'Ce compte est déconnecté : reconnectez-le d’abord.');
    return row;
  });
  return asSystem(db, async (trx) => {
    let status: 'paused' | 'connected' | 'expired' = 'paused';
    if (!paused) {
      // À la reprise, l'état réel de la connexion décide (la surveillance quotidienne affinera).
      const token = await trx.selectFrom('social_tokens').select(['expires_at', 'refresh_expires_at', 'revoked_at']).where('account_id', '=', accountId).executeTakeFirst();
      // Un jeton refusé par LinkedIn le reste jusqu'à la reconnexion, quelle que soit sa date.
      const valid = token !== undefined && token.revoked_at === null && (token.refresh_expires_at ?? token.expires_at).getTime() > now.getTime();
      status = valid ? 'connected' : 'expired';
      // Un compte arrêté n'est plus facturé : le remettre en service est une dépense (X2-03).
      if (status === 'connected' && account.status === 'paused') await spendConnectionApproval(trx, userId, account.workspace_id);
    }
    await trx.updateTable('social_accounts').set({ status }).where('id', '=', accountId).execute();
    const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', account.workspace_id).executeTakeFirstOrThrow();
    await audit(trx, ws.org_id, account.workspace_id, userId, paused ? 'compte.pause' : 'compte.reprise', 'social_account', accountId, {}, now);
    return status;
  });
}

/**
 * PUB-09 : publication manuelle (envoi par e-mail au titulaire au créneau) ou automatique,
 * choisie par un administrateur ou par le titulaire du compte.
 */
export async function setPublishMode(db: Database, userId: string, accountId: string, mode: 'auto' | 'manual', now: Date): Promise<void> {
  if (mode !== 'auto' && mode !== 'manual') throw new RefusedError('choix_inconnu', 'Choix inconnu.');
  const account = await asUser(db, userId, async (trx) => {
    const row = await trx.selectFrom('social_accounts').select(['workspace_id', 'holder_user_id']).where('id', '=', accountId).executeTakeFirst();
    if (row === undefined) throw new NotFoundError('Compte');
    if (row.holder_user_id !== userId && !(await isManager(trx, userId, row.workspace_id))) throw new ForbiddenError('publishMode');
    return row;
  });
  await asSystem(db, async (trx) => {
    await trx.updateTable('social_accounts').set({ publish_mode: mode }).where('id', '=', accountId).execute();
    const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', account.workspace_id).executeTakeFirstOrThrow();
    await audit(trx, ws.org_id, account.workspace_id, userId, mode === 'manual' ? 'compte.publication_manuelle' : 'compte.publication_automatique', 'social_account', accountId, {}, now);
  });
}

/**
 * LNK-08 : publication par un scénario du client (Make, Zapier, n8n…). L'adresse doit être
 * publique et en HTTPS ; le secret de signature (HMAC-SHA256) est renvoyé une seule fois.
 */
export async function setAccountWebhook(db: Database, cipher: TokenEncryptor, userId: string, accountId: string, rawUrl: string, now: Date): Promise<string> {
  let url: URL;
  try {
    url = checkPublicUrl(rawUrl.trim());
  } catch {
    throw new RefusedError('webhook_invalide', 'Adresse de webhook invalide ou interdite.');
  }
  if (url.protocol !== 'https:' || url.toString().length > 500) throw new RefusedError('webhook_invalide', 'L’adresse du webhook doit commencer par https://.');
  const account = await asUser(db, userId, async (trx) => {
    const row = await trx.selectFrom('social_accounts').select(['workspace_id', 'holder_user_id']).where('id', '=', accountId).executeTakeFirst();
    if (row === undefined) throw new NotFoundError('Compte');
    if (row.holder_user_id !== userId && !(await isManager(trx, userId, row.workspace_id))) throw new ForbiddenError('webhook');
    return row;
  });
  const secret = `whsec_${randomBytes(24).toString('hex')}`;
  await asSystem(db, async (trx) => {
    const values = { url: url.toString(), secret_enc: Buffer.from(cipher.encrypt(secret, `webhook:${accountId}`)), created_by: userId, created_at: now };
    await trx.insertInto('account_webhooks').values({ account_id: accountId, workspace_id: account.workspace_id, ...values }).onConflict((oc) => oc.column('account_id').doUpdateSet(values)).execute();
    await trx.updateTable('social_accounts').set({ publish_mode: 'webhook' }).where('id', '=', accountId).execute();
    const ws = await trx.selectFrom('workspaces').select('org_id').where('id', '=', account.workspace_id).executeTakeFirstOrThrow();
    await audit(trx, ws.org_id, account.workspace_id, userId, 'compte.publication_webhook', 'social_account', accountId, { host: url.host }, now);
  });
  return secret;
}

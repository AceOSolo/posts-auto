/**
 * Droits d'une personne sur un compte LinkedIn d'un espace (cahier des charges, 3.2 et 3.3).
 *
 * Lus sous l'identité de la personne (RLS) : on ne peut pas se fabriquer de droits sur
 * un espace qu'on ne voit pas.
 */
import type { Actor } from '@posts-auto/core';
import type { Tx } from '@posts-auto/db';

export type WorkspaceRole = 'owner' | 'admin' | 'editor' | 'contributor' | 'viewer';

export interface Access {
  readonly userId: string;
  /** Rôle effectif dans l'espace ; le propriétaire de l'organisation a tous les droits. */
  readonly role: WorkspaceRole | null;
  /** Lien avec le compte : titulaire, validateur délégué ou aucun (ROL-01). */
  readonly relation: 'holder' | 'delegate' | 'none';
  /** Acteur pour le moteur de règles. */
  readonly actor: Actor;
}

export async function loadAccess(trx: Tx, userId: string, workspaceId: string, accountId: string): Promise<Access> {
  const membership = await trx
    .selectFrom('workspace_members')
    .select('role')
    .where('workspace_id', '=', workspaceId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  const ownership = await trx
    .selectFrom('org_members as o')
    .innerJoin('workspaces as w', 'w.org_id', 'o.org_id')
    .select('o.role')
    .where('w.id', '=', workspaceId)
    .where('o.user_id', '=', userId)
    .where('o.role', '=', 'owner')
    .executeTakeFirst();
  const account = await trx.selectFrom('social_accounts').select('holder_user_id').where('id', '=', accountId).executeTakeFirst();
  const delegate = await trx
    .selectFrom('account_delegates')
    .select('user_id')
    .where('account_id', '=', accountId)
    .where('user_id', '=', userId)
    .executeTakeFirst();

  const role: WorkspaceRole | null = ownership ? 'owner' : ((membership?.role as WorkspaceRole | undefined) ?? null);
  // Matrice 3.3 : un lecteur ne valide pas, même s'il a été coché comme délégué.
  const relation = account?.holder_user_id === userId ? 'holder' : delegate !== undefined && role !== 'viewer' ? 'delegate' : 'none';
  return {
    userId,
    role,
    relation,
    actor: { kind: 'user', userId, accountRelation: relation, isWorkspaceManager: role === 'owner' || role === 'admin' },
  };
}

/** Corriger le texte d'un post (matrice 3.3 ; VAL-02 « corriger puis valider »). */
export function canEditPost(access: Access): boolean {
  return access.role === 'owner' || access.role === 'admin' || access.role === 'editor' || access.relation !== 'none';
}

/** Changer la date et l'heure d'un post (matrice 3.3 « replanifier »). */
export const canReschedulePost = canEditPost;

/** Rôle effectif d'une personne dans un espace (lu sous RLS) ; `null` si l'espace lui est invisible ou étranger. */
export async function workspaceRole(trx: Tx, userId: string, workspaceId: string): Promise<WorkspaceRole | null> {
  const workspace = await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirst();
  if (workspace === undefined) return null;
  const owner = await trx
    .selectFrom('org_members')
    .select('role')
    .where('org_id', '=', workspace.org_id)
    .where('user_id', '=', userId)
    .where('role', '=', 'owner')
    .executeTakeFirst();
  if (owner !== undefined) return 'owner';
  const member = await trx
    .selectFrom('workspace_members')
    .select('role')
    .where('workspace_id', '=', workspaceId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return (member?.role as WorkspaceRole | undefined) ?? null;
}

/** Ligne éditoriale, fiches de compte, planning, génération (matrice 3.3). */
export function canManageContent(role: WorkspaceRole | null): boolean {
  return role === 'owner' || role === 'admin' || role === 'editor';
}

/** Proposer une idée ou une demande de post : tout le monde, sauf les lecteurs (matrice 3.3). */
export function canPropose(role: WorkspaceRole | null): boolean {
  return role !== null && role !== 'viewer';
}

/** Connecter son propre profil LinkedIn (matrice 3.3) : tout membre, sauf les lecteurs. */
export function canConnectOwnProfile(role: WorkspaceRole | null): boolean {
  return role !== null && role !== 'viewer';
}

/** Connecter une page, régler les validateurs, suspendre un compte (matrice 3.3). */
export function canManageAccounts(role: WorkspaceRole | null): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * Comptes dont la personne peut voir les statistiques (matrice 3.3, règles LinkedIn, section 8.2).
 *
 * - Profil personnel : son titulaire et ses validateurs délégués, personne d'autre.
 * - Page : propriétaire, administrateur, éditeur, lecteur, et les personnes liées à la page.
 * - Contributeur : uniquement les comptes auxquels il est lié.
 */
export async function statsVisibleAccounts(trx: Tx, userId: string, workspaceId: string, role: WorkspaceRole | null): Promise<ReadonlySet<string>> {
  const accounts = await trx.selectFrom('social_accounts').select(['id', 'kind', 'holder_user_id']).where('workspace_id', '=', workspaceId).execute();
  const delegated = await trx.selectFrom('account_delegates').select('account_id').where('workspace_id', '=', workspaceId).where('user_id', '=', userId).execute();
  const delegatedIds = new Set(role === 'viewer' ? [] : delegated.map((row) => row.account_id));
  const seesPages = role === 'owner' || role === 'admin' || role === 'editor' || role === 'viewer';
  return new Set(accounts.filter((a) => a.holder_user_id === userId || delegatedIds.has(a.id) || (a.kind === 'page' && seesPages)).map((a) => a.id));
}

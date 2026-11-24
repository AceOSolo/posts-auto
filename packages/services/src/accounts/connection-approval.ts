/**
 * Accord pour un nouveau compte LinkedIn chez une agence abonnée.
 *
 * Chaque compte connecté s'ajoute à la facture de l'agence : seul son propriétaire engage cette
 * dépense. Un contact client ou un collaborateur demande ; le propriétaire est prévenu, autorise
 * ou refuse. Un accord vaut pour un seul nouveau compte. Renouveler une connexion existante reste
 * toujours possible (LNK-04), et rien ne change pendant l'essai, où aucun compte n'est facturé.
 */
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { workspaceRole } from '../access.ts';
import { audit } from '../audit.ts';
import { notifyConnectionLimit } from '../billing/trial.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';

/** Abonnement en cours : un compte de plus se retrouve sur la prochaine facture. */
const BILLED_STATUSES = ['active', 'past_due', 'unpaid'] as const;

export const AGENCY_APPROVAL_NEEDED = 'Votre agence décide de l’ajout des comptes LinkedIn : demandez-lui son accord.';

export interface ConnectionApproval {
  /** La personne doit obtenir l'accord du propriétaire avant de connecter ce compte. */
  readonly required: boolean;
  /** Sa demande est déjà partie et attend une réponse. */
  readonly requested: boolean;
}

export interface ConnectionRequest {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly requestedAt: Date;
}

/** La dépense d'un nouveau compte revient-elle au propriétaire de l'agence ? */
async function ownerDecides(trx: Tx, userId: string, workspaceId: string): Promise<boolean> {
  const workspace = await trx.selectFrom('workspaces as w').innerJoin('organizations as o', 'o.id', 'w.org_id').select(['w.org_id', 'o.kind']).where('w.id', '=', workspaceId).executeTakeFirstOrThrow();
  if (workspace.kind !== 'agence') return false;
  const owner = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', workspace.org_id).where('user_id', '=', userId).where('role', '=', 'owner').executeTakeFirst();
  if (owner !== undefined) return false;
  const billed = await trx.selectFrom('subscriptions').select('org_id').where('org_id', '=', workspace.org_id).where('status', 'in', [...BILLED_STATUSES]).executeTakeFirst();
  return billed !== undefined;
}

/** Ce que la personne doit faire avant de connecter un profil ou une page dans cet espace. */
export async function connectionApproval(db: Database, userId: string, workspaceId: string, kind: 'profile' | 'page' = 'profile'): Promise<ConnectionApproval> {
  const role = await asUser(db, userId, (trx) => workspaceRole(trx, userId, workspaceId));
  if (role === null) throw new NotFoundError('Espace');
  return asSystem(db, async (trx) => {
    if (!(await ownerDecides(trx, userId, workspaceId))) return { required: false, requested: false };
    if (kind === 'profile') {
      const held = await trx.selectFrom('social_accounts').select('id').where('workspace_id', '=', workspaceId).where('holder_user_id', '=', userId).where('kind', '=', 'profile').where('status', '<>', 'revoked').executeTakeFirst();
      if (held !== undefined) return { required: false, requested: false };
    }
    const member = await trx.selectFrom('workspace_members').select(['connection_requested_at', 'connection_approved_at']).where('workspace_id', '=', workspaceId).where('user_id', '=', userId).executeTakeFirst();
    if (member?.connection_approved_at != null) return { required: false, requested: false };
    return { required: true, requested: member?.connection_requested_at != null };
  });
}

export interface ConnectionHolder {
  readonly personName: string;
  readonly workspaceName: string;
  /** Espace d'un client d'agence : le compte connecté publiera pour ce client. */
  readonly agencyClient: boolean;
  /** Personne de l'agence : elle confirme que c'est bien son profil qu'elle rattache à ce client. */
  readonly confirmHolder: boolean;
}

/** À qui appartiendra le profil connecté ici : dit avant LinkedIn (X2-05). */
export async function connectionHolder(db: Database, userId: string, workspaceId: string): Promise<ConnectionHolder> {
  const role = await asUser(db, userId, (trx) => workspaceRole(trx, userId, workspaceId));
  if (role === null) throw new NotFoundError('Espace');
  return asSystem(db, async (trx) => {
    const workspace = await trx.selectFrom('workspaces as w').innerJoin('organizations as o', 'o.id', 'w.org_id').select(['w.name', 'o.kind']).where('w.id', '=', workspaceId).executeTakeFirstOrThrow();
    const person = await trx.selectFrom('users').select(['full_name', 'email']).where('id', '=', userId).executeTakeFirstOrThrow();
    const agencyClient = workspace.kind === 'agence';
    const held = await trx.selectFrom('social_accounts').select('id').where('workspace_id', '=', workspaceId).where('holder_user_id', '=', userId).where('kind', '=', 'profile').where('status', '<>', 'revoked').executeTakeFirst();
    return { personName: person.full_name ?? person.email, workspaceName: workspace.name, agencyClient, confirmHolder: agencyClient && held === undefined && (role === 'owner' || role === 'admin' || role === 'editor') };
  });
}

/**
 * Proposer à cette personne de connecter son profil ? Ni à celle qui valide déjà un compte de
 * l'espace, ni à l'agence sur l'espace de son client, ni à un contact sans accord (X2-03, X2-05).
 */
export async function shouldOfferProfile(db: Database, userId: string, workspaceId: string): Promise<boolean> {
  const role = await asUser(db, userId, (trx) => workspaceRole(trx, userId, workspaceId));
  if (role === null || role === 'viewer') return false;
  if ((await connectionHolder(db, userId, workspaceId)).confirmHolder) return false;
  const delegate = await asSystem(db, (trx) => trx.selectFrom('account_delegates').select('account_id').where('workspace_id', '=', workspaceId).where('user_id', '=', userId).executeTakeFirst());
  if (delegate !== undefined) return false;
  return !(await connectionApproval(db, userId, workspaceId)).required;
}

/**
 * Au moment d'ajouter un compte, dans la transaction de la connexion : sans accord, rien n'est
 * enregistré ; avec un accord, il est consommé. La ligne est verrouillée : deux connexions
 * simultanées ne peuvent pas utiliser le même accord.
 */
export async function spendConnectionApproval(trx: Tx, userId: string, workspaceId: string): Promise<void> {
  const decides = await ownerDecides(trx, userId, workspaceId);
  const member = await trx.selectFrom('workspace_members').select(['connection_approved_at', 'connection_requested_at']).where('workspace_id', '=', workspaceId).where('user_id', '=', userId).forUpdate().executeTakeFirst();
  if (decides && member?.connection_approved_at == null) throw new RefusedError('accord_agence_requis', AGENCY_APPROVAL_NEEDED);
  if (member?.connection_approved_at == null && member?.connection_requested_at == null) return;
  await trx
    .updateTable('workspace_members')
    .set({ connection_approved_at: null, connection_approved_by: null, connection_requested_at: null })
    .where('workspace_id', '=', workspaceId)
    .where('user_id', '=', userId)
    .execute();
}

/** Le contact demande l'accord : le propriétaire est prévenu, une fois par personne et par jour. */
export async function requestConnectionApproval(db: Database, userId: string, workspaceId: string, now: Date, kind: 'profile' | 'page' = 'profile'): Promise<boolean> {
  const state = await connectionApproval(db, userId, workspaceId, kind);
  if (!state.required) return false;
  await asSystem(db, (trx) =>
    trx
      .updateTable('workspace_members')
      .set((eb) => ({ connection_requested_at: eb.fn.coalesce('connection_requested_at', eb.val(now)) }))
      .where('workspace_id', '=', workspaceId)
      .where('user_id', '=', userId)
      .execute(),
  );
  return notifyConnectionLimit(db, userId, workspaceId, now, 'accord');
}

/** Dans la transaction d'une invitation ou d'une décision du propriétaire. */
export async function grantConnection(trx: Tx, workspaceId: string, memberId: string, ownerId: string, now: Date): Promise<void> {
  await trx
    .updateTable('workspace_members')
    .set({ connection_approved_at: now, connection_approved_by: ownerId, connection_requested_at: null })
    .where('workspace_id', '=', workspaceId)
    .where('user_id', '=', memberId)
    .execute();
}

/** Demandes en attente, lues par le propriétaire seul. */
export async function listConnectionRequests(db: Database, userId: string, workspaceId: string): Promise<ConnectionRequest[]> {
  const role = await asUser(db, userId, (trx) => workspaceRole(trx, userId, workspaceId));
  if (role === null) throw new NotFoundError('Espace');
  if (role !== 'owner') return [];
  const rows = await asSystem(db, async (trx) => {
    // Pendant l'essai, aucun compte n'est facturé : il n'y a rien à décider.
    const billed = await trx
      .selectFrom('workspaces as w')
      .innerJoin('subscriptions as s', 's.org_id', 'w.org_id')
      .innerJoin('organizations as o', 'o.id', 'w.org_id')
      .select('s.org_id')
      .where('w.id', '=', workspaceId)
      .where('o.kind', '=', 'agence')
      .where('s.status', 'in', [...BILLED_STATUSES])
      .executeTakeFirst();
    if (billed === undefined) return [];
    return trx
      .selectFrom('workspace_members as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select(['m.user_id', 'u.full_name', 'u.email', 'm.connection_requested_at'])
      .where('m.workspace_id', '=', workspaceId)
      .where('m.connection_requested_at', 'is not', null)
      .where('m.connection_approved_at', 'is', null)
      .orderBy('m.connection_requested_at')
      .execute();
  });
  return rows.map((row) => ({ userId: row.user_id, name: row.full_name ?? row.email, email: row.email, requestedAt: row.connection_requested_at as Date }));
}

/** Le propriétaire autorise ou refuse ; la personne reçoit la réponse. */
export async function decideConnectionRequest(db: Database, ownerId: string, workspaceId: string, memberId: string, approved: boolean, now: Date): Promise<void> {
  const role = await asUser(db, ownerId, (trx) => workspaceRole(trx, ownerId, workspaceId));
  if (role === null) throw new NotFoundError('Espace');
  if (role !== 'owner') throw new ForbiddenError('approveConnection');
  await asSystem(db, async (trx) => {
    const pending = await trx.selectFrom('workspace_members').select('connection_requested_at').where('workspace_id', '=', workspaceId).where('user_id', '=', memberId).forUpdate().executeTakeFirst();
    if (pending === undefined) throw new NotFoundError('Membre');
    // Deuxième clic, ou réponse déjà donnée dans un autre onglet : rien à refaire.
    if (pending.connection_requested_at === null) return;
    if (approved) await grantConnection(trx, workspaceId, memberId, ownerId, now);
    else await trx.updateTable('workspace_members').set({ connection_requested_at: null }).where('workspace_id', '=', workspaceId).where('user_id', '=', memberId).execute();
    const workspace = await trx.selectFrom('workspaces').select('name').where('id', '=', workspaceId).executeTakeFirstOrThrow();
    const payload = JSON.stringify({ workspaceId, workspaceName: workspace.name, approved });
    await trx
      .insertInto('notifications')
      .values((['email', 'in_app'] as const).map((channel) => ({ user_id: memberId, workspace_id: workspaceId, kind: 'connexion_autorisee', channel, payload, created_at: now })))
      .execute();
    await audit(trx, { workspaceId, actorUserId: ownerId, action: approved ? 'compte.connexion_autorisee' : 'compte.connexion_refusee', entity: 'user', entityId: memberId, details: {}, at: now });
  });
}

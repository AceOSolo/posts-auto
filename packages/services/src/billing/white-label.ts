/**
 * Marque blanche des agences (chantier M12, ROL-04 ; docs/cadrage/02-ce-qui-manque.md).
 *
 * Une agence choisit le nom qui signe les e-mails envoyés aux contacts de ses clients (« Agence
 * Dupont » au lieu de « Rostra »). L'équipe de l'agence elle-même garde le nom du produit : elle
 * sait avec quel outil elle travaille.
 */
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { workspaceRole } from '../access.ts';
import { cleanText } from '../audit.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';

async function agencyOwnerOrg(db: Database, userId: string, workspaceId: string): Promise<{ orgId: string; name: string | null }> {
  return asUser(db, userId, async (trx) => {
    const role = await workspaceRole(trx, userId, workspaceId);
    if (role === null) throw new NotFoundError('Espace');
    if (role !== 'owner') throw new ForbiddenError('whiteLabel');
    const org = await trx
      .selectFrom('workspaces as w')
      .innerJoin('organizations as o', 'o.id', 'w.org_id')
      .select(['o.id', 'o.kind', 'o.white_label_name'])
      .where('w.id', '=', workspaceId)
      .executeTakeFirstOrThrow();
    if (org.kind !== 'agence') throw new RefusedError('marque_blanche_agence', 'La marque blanche est réservée aux agences.');
    return { orgId: org.id, name: org.white_label_name };
  });
}

export async function whiteLabelName(db: Database, userId: string, workspaceId: string): Promise<string | null> {
  return (await agencyOwnerOrg(db, userId, workspaceId)).name;
}

/** Nom choisi par l'agence ; vide : le nom du produit revient. */
export async function setWhiteLabelName(db: Database, userId: string, workspaceId: string, name: string): Promise<void> {
  const { orgId } = await agencyOwnerOrg(db, userId, workspaceId);
  const clean = cleanText(name, 60);
  if (clean !== null && clean.length < 2) throw new RefusedError('marque_blanche_courte', 'Le nom doit compter au moins deux caractères.');
  await asSystem(db, (trx) => trx.updateTable('organizations').set({ white_label_name: clean }).where('id', '=', orgId).execute());
}

/**
 * Expéditeur d'un e-mail de notification (code système) : le nom de l'agence pour un contact de
 * son client, rien sinon (le nom par défaut s'applique).
 */
export async function senderNameFor(trx: Tx, workspaceId: string, recipientUserId: string): Promise<string | null> {
  const org = await trx
    .selectFrom('workspaces as w')
    .innerJoin('organizations as o', 'o.id', 'w.org_id')
    .select(['o.id', 'o.kind', 'o.white_label_name'])
    .where('w.id', '=', workspaceId)
    .executeTakeFirst();
  if (org === undefined || org.kind !== 'agence' || org.white_label_name === null) return null;
  const agencyMember = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', org.id).where('user_id', '=', recipientUserId).executeTakeFirst();
  return agencyMember === undefined ? org.white_label_name : null;
}

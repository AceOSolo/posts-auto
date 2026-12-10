/**
 * Marque blanche des agences (chantier M12, ROL-03 et ROL-04 ; docs/cadrage/02-ce-qui-manque.md).
 *
 * Une agence choisit le nom qui signe les e-mails envoyés aux contacts de ses clients (« Agence
 * Dupont » au lieu de « Rostra »), sa couleur et son logo. Ses clients les voient dans l'application,
 * sur la page de validation ouverte depuis un e-mail et dans le rapport mensuel. L'équipe de l'agence
 * elle-même garde le nom du produit : elle sait avec quel outil elle travaille.
 */
import { createHash } from 'node:crypto';
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { contrastRatio } from '@posts-auto/visuals';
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

/** Ce que l'agence a réglé, pour sa page de réglages. */
export interface WhiteLabelSettings {
  readonly name: string | null;
  readonly color: string | null;
  readonly logoVersion: string | null;
  readonly orgId: string;
}

export async function whiteLabelSettings(db: Database, userId: string, workspaceId: string): Promise<WhiteLabelSettings> {
  const { orgId, name } = await agencyOwnerOrg(db, userId, workspaceId);
  const row = await asSystem(db, (trx) => trx.selectFrom('organizations').select(['white_label_color', 'white_label_logo_at']).where('id', '=', orgId).executeTakeFirstOrThrow());
  return { orgId, name, color: row.white_label_color, logoVersion: logoVersion(row.white_label_logo_at) };
}

/** Contraste minimal d'un texte blanc sur la couleur de l'agence (WCAG AA, texte courant). */
export const BRAND_MIN_CONTRAST = 4.5;
export const BRAND_LOGO_MAX_BYTES = 300_000;

/** Type réel du fichier, lu dans ses premiers octets : seuls PNG et JPEG entrent dans le rapport PDF. */
export function logoType(bytes: Uint8Array): 'image/png' | 'image/jpeg' | null {
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return null;
}

/** Couleur saisie (#rrggbb), lisible sous un texte blanc ; vide : la couleur de Rostra revient. */
export function cleanBrandColor(value: string): string | null {
  const color = value.trim().toLowerCase();
  if (color === '') return null;
  if (!/^#[0-9a-f]{6}$/.test(color)) throw new RefusedError('couleur_marque_invalide', 'Choisissez une couleur au format #rrggbb.');
  if (contrastRatio('#ffffff', color) < BRAND_MIN_CONTRAST) throw new RefusedError('couleur_marque_illisible', 'Cette couleur est trop claire : un texte blanc posé dessus serait difficile à lire. Choisissez une teinte plus foncée.');
  return color;
}

/**
 * Couleur et logo de l'agence. `logo` : un nouveau fichier ; `removeLogo` : retirer celui en place.
 * Sans l'un ni l'autre, le logo ne change pas.
 */
export async function setWhiteLabelBrand(
  db: Database,
  userId: string,
  workspaceId: string,
  input: { readonly color: string; readonly logo?: Uint8Array | null; readonly removeLogo?: boolean },
  now: Date,
): Promise<void> {
  const { orgId } = await agencyOwnerOrg(db, userId, workspaceId);
  const color = cleanBrandColor(input.color);
  let logo: { bytes: Uint8Array; type: 'image/png' | 'image/jpeg' } | null = null;
  if (input.logo && input.logo.length > 0) {
    if (input.logo.length > BRAND_LOGO_MAX_BYTES) throw new RefusedError('logo_marque_trop_lourd', 'Le logo dépasse 300 Ko : enregistrez-le en plus petit.');
    const type = logoType(input.logo);
    if (type === null) throw new RefusedError('logo_marque_format', 'Le logo doit être une image PNG ou JPEG.');
    logo = { bytes: input.logo, type };
  }
  await asSystem(db, (trx) =>
    trx
      .updateTable('organizations')
      .set({
        white_label_color: color,
        ...(logo !== null
          ? { white_label_logo: Buffer.from(logo.bytes), white_label_logo_type: logo.type, white_label_logo_at: now }
          : input.removeLogo
            ? { white_label_logo: null, white_label_logo_type: null, white_label_logo_at: null }
            : {}),
      })
      .where('id', '=', orgId)
      .execute(),
  );
}

const logoVersion = (at: Date | null): string | null => (at === null ? null : createHash('sha256').update(at.toISOString()).digest('hex').slice(0, 12));

/** La marque que voient les clients d'une agence ; null : celle de Rostra. */
export interface AgencyBrand {
  readonly orgId: string;
  readonly name: string;
  readonly color: string | null;
  /** Couleur des liens et du survol : la même, assombrie. */
  readonly colorDark: string | null;
  /** Change à chaque nouveau logo : sert d'adresse au fichier, qui se garde alors en cache. */
  readonly logoVersion: string | null;
}

/** La couleur assombrie de 20 % : survol des boutons, liens. */
export function darken(hex: string, amount = 0.2): string {
  const channels = [1, 3, 5].map((i) => Math.round(Number.parseInt(hex.slice(i, i + 2), 16) * (1 - amount)));
  return `#${channels.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Marque de l'agence d'un espace, pour une personne donnée : null si l'espace n'est pas celui d'une
 * agence, si l'agence n'a rien réglé, ou si la personne fait partie de l'équipe de l'agence.
 * `recipientUserId` null : un document destiné au client (rapport mensuel).
 */
export async function agencyBrandFor(trx: Tx, workspaceId: string, recipientUserId: string | null): Promise<AgencyBrand | null> {
  const org = await trx
    .selectFrom('workspaces as w')
    .innerJoin('organizations as o', 'o.id', 'w.org_id')
    .select(['o.id', 'o.kind', 'o.name', 'o.white_label_name', 'o.white_label_color', 'o.white_label_logo_at'])
    .where('w.id', '=', workspaceId)
    .executeTakeFirst();
  if (org === undefined || org.kind !== 'agence') return null;
  if (org.white_label_name === null && org.white_label_color === null && org.white_label_logo_at === null) return null;
  if (recipientUserId !== null) {
    const agencyMember = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', org.id).where('user_id', '=', recipientUserId).executeTakeFirst();
    if (agencyMember !== undefined) return null;
  }
  return {
    orgId: org.id,
    name: org.white_label_name ?? org.name,
    color: org.white_label_color,
    colorDark: org.white_label_color === null ? null : darken(org.white_label_color),
    logoVersion: logoVersion(org.white_label_logo_at),
  };
}

/**
 * Marque de l'application pour une personne : celle de l'agence quand tous ses espaces sont des
 * clients d'une même agence et qu'elle ne fait partie d'aucune organisation (un contact de client).
 */
export async function appBrandFor(db: Database, userId: string): Promise<AgencyBrand | null> {
  return asSystem(db, async (trx) => {
    const inOrg = await trx.selectFrom('org_members').select('org_id').where('user_id', '=', userId).executeTakeFirst();
    if (inOrg !== undefined) return null;
    const spaces = await trx
      .selectFrom('workspace_members as m')
      .innerJoin('workspaces as w', 'w.id', 'm.workspace_id')
      .select(['w.id', 'w.org_id'])
      .where('m.user_id', '=', userId)
      .execute();
    const orgs = new Set(spaces.map((s) => s.org_id));
    if (orgs.size !== 1) return null;
    return agencyBrandFor(trx, spaces[0]?.id as string, userId);
  });
}

/** Logo d'une agence, servi tel quel ; null si l'organisation n'est pas une agence ou n'en a pas. */
export async function agencyLogo(db: Database, orgId: string): Promise<{ bytes: Uint8Array; type: string; version: string } | null> {
  const row = await asSystem(db, (trx) =>
    trx.selectFrom('organizations').select(['kind', 'white_label_logo', 'white_label_logo_type', 'white_label_logo_at']).where('id', '=', orgId).executeTakeFirst(),
  );
  if (row === undefined || row.kind !== 'agence' || row.white_label_logo === null || row.white_label_logo_type === null) return null;
  return { bytes: new Uint8Array(row.white_label_logo), type: row.white_label_logo_type, version: logoVersion(row.white_label_logo_at) as string };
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

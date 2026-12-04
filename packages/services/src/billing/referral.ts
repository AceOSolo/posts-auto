/**
 * Parrainage (chantier M15, docs/cadrage/02-ce-qui-manque.md).
 *
 * Le propriétaire d'une organisation partage son lien (/inscription?parrain=<code>). L'entreprise
 * qui s'inscrit par ce lien est rattachée à son parrain ; quand elle paie son premier mois, le
 * parrainage est qualifié et un mois est offert aux deux. Au départ, l'éditeur crédite ce mois
 * dans Stripe à la main, depuis le back-office (page Croissance).
 *
 * Garde-fous : pas d'auto-parrainage (même organisation, ou même domaine d'e-mail professionnel),
 * un seul parrain par organisation, récompense seulement après un vrai paiement.
 */
import { randomBytes } from 'node:crypto';
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { workspaceRole } from '../access.ts';
import { audit } from '../audit.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { requirePlatformAdmin } from '../admin/platform.ts';

const CODE = /^[a-z0-9]{8}$/;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
/** Messageries grand public : un même domaine n'y dit rien d'une même entreprise. */
const PUBLIC_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'outlook.fr', 'hotmail.com', 'hotmail.fr', 'live.com', 'live.fr', 'yahoo.com', 'yahoo.fr', 'icloud.com', 'me.com', 'orange.fr', 'free.fr', 'sfr.fr', 'laposte.net', 'wanadoo.fr', 'proton.me', 'protonmail.com', 'gmx.fr', 'gmx.com']);

export function cleanReferralCode(raw: unknown): string | null {
  const code = String(raw ?? '').trim().toLowerCase();
  return CODE.test(code) ? code : null;
}

function newCode(): string {
  const bytes = randomBytes(8);
  return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
}

const domainOf = (email: string) => email.split('@')[1]?.toLowerCase() ?? '';

export interface ReferralOverview {
  readonly code: string;
  /** Organisations inscrites par le lien. */
  readonly signedUp: number;
  /** Parmi elles, celles qui ont payé leur premier mois. */
  readonly qualified: number;
}

/** Lien de parrainage du propriétaire (le code est créé au premier besoin). */
export async function referralOverview(db: Database, userId: string, workspaceId: string): Promise<ReferralOverview> {
  const orgId = await asUser(db, userId, async (trx) => {
    const role = await workspaceRole(trx, userId, workspaceId);
    if (role === null) throw new NotFoundError('Espace');
    if (role !== 'owner') throw new ForbiddenError('referral');
    return (await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow()).org_id;
  });
  return asSystem(db, async (trx) => {
    let code = (await trx.selectFrom('organizations').select('referral_code').where('id', '=', orgId).executeTakeFirstOrThrow()).referral_code;
    while (code === null) {
      const candidate = newCode();
      const taken = await trx.selectFrom('organizations').select('id').where('referral_code', '=', candidate).executeTakeFirst();
      if (taken === undefined) {
        await trx.updateTable('organizations').set({ referral_code: candidate }).where('id', '=', orgId).where('referral_code', 'is', null).execute();
        code = (await trx.selectFrom('organizations').select('referral_code').where('id', '=', orgId).executeTakeFirstOrThrow()).referral_code;
      }
    }
    const rows = await trx.selectFrom('referrals').select('qualified_at').where('referrer_org_id', '=', orgId).execute();
    return { code, signedUp: rows.length, qualified: rows.filter((r) => r.qualified_at !== null).length };
  });
}

/**
 * À la création d'une organisation par l'inscription : rattachement au parrain, si le code existe
 * et que ce n'est pas un auto-parrainage. Appelé dans la transaction de confirmSignup.
 */
export async function attachReferral(trx: Tx, code: string | null, referredOrgId: string, email: string, now: Date): Promise<boolean> {
  const clean = cleanReferralCode(code);
  if (clean === null) return false;
  const referrer = await trx.selectFrom('organizations').select('id').where('referral_code', '=', clean).executeTakeFirst();
  if (referrer === undefined || referrer.id === referredOrgId) return false;
  const domain = domainOf(email);
  if (!PUBLIC_DOMAINS.has(domain)) {
    const owners = await trx.selectFrom('org_members as m').innerJoin('users as u', 'u.id', 'm.user_id').select('u.email').where('m.org_id', '=', referrer.id).where('m.role', '=', 'owner').execute();
    if (owners.some((o) => domainOf(o.email) === domain)) return false;
  }
  await trx.insertInto('referrals').values({ referrer_org_id: referrer.id, referred_org_id: referredOrgId, created_at: now }).onConflict((oc) => oc.column('referred_org_id').doNothing()).execute();
  return true;
}

/** Tâche de facturation : un parrainage est qualifié au premier abonnement payé de l'organisation parrainée. */
export async function qualifyReferrals(db: Database, now: Date): Promise<number> {
  return asSystem(db, async (trx) => {
    const rows = await trx
      .updateTable('referrals')
      .set({ qualified_at: now })
      .where('qualified_at', 'is', null)
      .where((eb) => eb.exists(eb.selectFrom('subscriptions as s').select('s.org_id').whereRef('s.org_id', '=', 'referrals.referred_org_id').where('s.status', 'in', ['active', 'past_due', 'canceled'])))
      .returning('id')
      .execute();
    return rows.length;
  });
}

export interface ReferralToCredit {
  readonly id: string;
  readonly referrerOrgId: string;
  readonly referrerName: string;
  readonly referredOrgId: string;
  readonly referredName: string;
  readonly qualifiedAt: Date;
}

/** Back-office : parrainages qualifiés dont les mois offerts ne sont pas encore crédités. */
export async function referralsToCredit(db: Database, adminId: string): Promise<ReferralToCredit[]> {
  await requirePlatformAdmin(db, adminId);
  const rows = await asSystem(db, (trx) =>
    trx
      .selectFrom('referrals as r')
      .innerJoin('organizations as a', 'a.id', 'r.referrer_org_id')
      .innerJoin('organizations as b', 'b.id', 'r.referred_org_id')
      .select(['r.id', 'r.referrer_org_id', 'a.name as referrer_name', 'r.referred_org_id', 'b.name as referred_name', 'r.qualified_at'])
      .where('r.qualified_at', 'is not', null)
      .where('r.credited_at', 'is', null)
      .orderBy('r.qualified_at')
      .execute(),
  );
  return rows.map((r) => ({ id: r.id, referrerOrgId: r.referrer_org_id, referrerName: r.referrer_name, referredOrgId: r.referred_org_id, referredName: r.referred_name, qualifiedAt: r.qualified_at as Date }));
}

/** Back-office : les mois offerts ont été crédités aux deux organisations dans Stripe. */
export async function markReferralCredited(db: Database, adminId: string, referralId: string, now: Date): Promise<void> {
  await requirePlatformAdmin(db, adminId);
  const row = await asSystem(db, (trx) =>
    trx.updateTable('referrals').set({ credited_at: now, credited_by: adminId }).where('id', '=', referralId).where('qualified_at', 'is not', null).where('credited_at', 'is', null).returning('referred_org_id').executeTakeFirst(),
  );
  if (row === undefined) throw new RefusedError('parrainage_inconnu', 'Ce parrainage n’est pas à créditer.');
  await asSystem(db, async (trx) => {
    const ws = await trx.selectFrom('workspaces').select('id').where('org_id', '=', row.referred_org_id).orderBy('created_at').executeTakeFirst();
    if (ws !== undefined) await audit(trx, { workspaceId: ws.id, actorUserId: adminId, action: 'parrainage.credite', entity: 'organization', entityId: row.referred_org_id, details: {}, at: now });
  });
}

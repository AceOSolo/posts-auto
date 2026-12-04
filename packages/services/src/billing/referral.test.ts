import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError } from '../errors.ts';
import { confirmSignup, requestSignup } from '../onboarding/signup.ts';
import { cleanReferralCode, markReferralCredited, qualifyReferrals, referralOverview, referralsToCredit } from './referral.ts';

let db: Database;
let owner: string;
let workspaceId: string;
let admin: string;
let code: string;
const NOW = new Date('2026-12-04T09:00:00Z');

async function signUp(email: string, referralCode: string | null): Promise<string> {
  const request = await requestSignup(db, { termsAccepted: true, email, fullName: 'Filleul', orgName: `Org ${email}`, orgKind: 'entreprise', referralCode }, NOW);
  if (request.kind !== 'confirm') throw new Error(request.kind);
  const outcome = await confirmSignup(db, request.token, NOW);
  if (!outcome.ok) throw new Error('inscription');
  return (await asSystem(db, (trx) => trx.selectFrom('workspaces').select('org_id').where('id', '=', outcome.workspaceId).executeTakeFirstOrThrow())).org_id;
}

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  owner = org.ownerId;
  workspaceId = org.workspaceIds[0] as string;
  await asSystem(db, (trx) => trx.updateTable('users').set({ email: 'patron@parrain.fr' }).where('id', '=', owner).execute());
  admin = await createUser(db, 'admin');
  await asSystem(db, async (trx) => {
    await trx.insertInto('platform_admins').values({ user_id: admin }).execute();
    await trx.insertInto('user_totp').values({ user_id: admin, secret_encrypted: Buffer.from('x'), confirmed_at: NOW }).execute();
  });
});
afterAll(() => closeTestDatabase(db));

describe('parrainage (M15)', () => {
  it('le code est créé au premier besoin et reste le même ; réservé au propriétaire', async () => {
    const first = await referralOverview(db, owner, workspaceId);
    code = first.code;
    expect(code).toMatch(/^[a-z0-9]{8}$/);
    expect(await referralOverview(db, owner, workspaceId)).toEqual({ code, signedUp: 0, qualified: 0 });
    const editor = await createUser(db, 'editeur');
    await addMember(db, workspaceId, editor, 'editor');
    await expect(referralOverview(db, editor, workspaceId)).rejects.toBeInstanceOf(ForbiddenError);
    expect(cleanReferralCode(' ABCD2345 ')).toBe('abcd2345');
    expect(cleanReferralCode('../x')).toBeNull();
  });

  it('une inscription par le lien rattache le filleul ; pas d’auto-parrainage par le même domaine', async () => {
    const referred = await signUp('marie@filleul.fr', code);
    await signUp('collegue@parrain.fr', code);
    await signUp('perso@gmail.com', code);
    await signUp('autre@ailleurs.fr', 'inconnu1');
    const rows = await asSystem(db, (trx) => trx.selectFrom('referrals').select('referred_org_id').execute());
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.referred_org_id)).toContain(referred);
    expect(await referralOverview(db, owner, workspaceId)).toMatchObject({ signedUp: 2, qualified: 0 });
  });

  it('qualifié au premier paiement, puis crédité depuis le back-office', async () => {
    const referred = (await asSystem(db, (trx) => trx.selectFrom('referrals as r').innerJoin('organizations as o', 'o.id', 'r.referred_org_id').select(['r.id', 'r.referred_org_id']).where('o.name', '=', 'Org marie@filleul.fr').executeTakeFirstOrThrow()));
    expect(await qualifyReferrals(db, NOW)).toBe(0);
    await asSystem(db, (trx) =>
      trx.insertInto('subscriptions').values({ org_id: referred.referred_org_id, plan_key: 'essentiel', status: 'active', current_period_start: NOW, current_period_end: new Date(NOW.getTime() + 30 * 86_400_000) }).execute(),
    );
    expect(await qualifyReferrals(db, NOW)).toBe(1);
    expect(await referralOverview(db, owner, workspaceId)).toMatchObject({ qualified: 1 });
    const pending = await referralsToCredit(db, admin);
    expect(pending.map((p) => p.referredName)).toEqual(['Org marie@filleul.fr']);
    await markReferralCredited(db, admin, referred.id, NOW);
    expect(await referralsToCredit(db, admin)).toEqual([]);
    await expect(markReferralCredited(db, admin, referred.id, NOW)).rejects.toMatchObject({ code: 'parrainage_inconnu' });
  });
});

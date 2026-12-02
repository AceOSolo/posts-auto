import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { confirmEmailChange, requestEmailChange, transferOwnership } from '../accounts/identity.ts';
import { TERMS_VERSIONS, acceptSaleTerms, termsAcceptances } from '../rgpd/terms.ts';
import { aiPauseFor } from './allowance.ts';
import { syncBillingEmails } from './customer-email.ts';
import { FakeBilling } from './stripe.ts';

let db: Database;
const NOW = new Date('2026-11-23T10:00:00Z');

beforeAll(async () => {
  db = await openTestDatabase();
});
afterAll(() => closeTestDatabase(db));

const emailOf = async (userId: string) => (await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', userId).executeTakeFirstOrThrow())).email;
const pending = async (orgId: string) => (await asSystem(db, (trx) => trx.selectFrom('organizations').select('stripe_email_pending').where('id', '=', orgId).executeTakeFirstOrThrow())).stripe_email_pending;

async function customerOrg(customerId: string | null) {
  const org = await createOrganization(db);
  await asSystem(db, (trx) => trx.updateTable('organizations').set({ stripe_customer_id: customerId }).where('id', '=', org.orgId).execute());
  return org;
}

async function changeEmail(userId: string, email: string) {
  const request = await requestEmailChange(db, userId, email, NOW);
  if (request.kind !== 'send') throw new Error('demande non envoyée');
  await confirmEmailChange(db, request.token, NOW);
}

describe('adresse du client chez Stripe', () => {
  it('suit le changement d’e-mail du propriétaire', async () => {
    const org = await customerOrg('cus_email');
    const billing = new FakeBilling('http://localhost');
    await changeEmail(org.ownerId, `nouvelle-${org.orgId}@exemple.test`);
    expect(await pending(org.orgId)).toBe(`nouvelle-${org.orgId}@exemple.test`);
    await syncBillingEmails(db, billing);
    expect(billing.emails.get('cus_email')).toBe(`nouvelle-${org.orgId}@exemple.test`);
    expect(await pending(org.orgId)).toBeNull();
  });

  it('suit le transfert de propriété', async () => {
    const org = await customerOrg('cus_transfert');
    const ws = org.workspaceIds[0] as string;
    const heir = await createUser(db, 'heritiere');
    await addMember(db, ws, heir, 'admin');
    await transferOwnership(db, org.ownerId, ws, heir, NOW);
    const billing = new FakeBilling('http://localhost');
    await syncBillingEmails(db, billing);
    expect(billing.emails.get('cus_transfert')).toBe(await emailOf(heir));
  });

  it('une panne de Stripe ne perd pas l’adresse : le passage suivant la transmet', async () => {
    const org = await customerOrg('cus_panne');
    const email = `panne-${org.orgId}@exemple.test`;
    await changeEmail(org.ownerId, email);
    const billing = new FakeBilling('http://localhost');
    const down = Object.assign(Object.create(billing) as FakeBilling, { updateCustomerEmail: async () => Promise.reject(new Error('Stripe injoignable')) });
    expect((await syncBillingEmails(db, down)).failed).toContain(org.orgId);
    expect(await pending(org.orgId)).toBe(email);
    expect((await syncBillingEmails(db, billing)).updated).toContain(org.orgId);
    expect(billing.emails.get('cus_panne')).toBe(email);
  });

  it('sans client Stripe, rien n’est noté', async () => {
    const org = await customerOrg(null);
    await changeEmail(org.ownerId, `sans-client-${org.orgId}@exemple.test`);
    expect(await pending(org.orgId)).toBeNull();
  });
});

describe('acceptation à la souscription', () => {
  it('trace les conditions de vente et l’accord de sous-traitance, chacun à sa version', async () => {
    const org = await createOrganization(db);
    await acceptSaleTerms(db, org.ownerId, org.workspaceIds[0] as string, NOW, '203.0.113.7');
    const accepted = (await termsAcceptances(db, org.ownerId)).filter((a) => a.context === 'souscription');
    expect(accepted.map((a) => [a.document, a.version]).sort()).toEqual([
      ['cgv', TERMS_VERSIONS.cgv],
      ['dpa', TERMS_VERSIONS.dpa],
    ]);
  });
});

describe('boutons d’IA remplacés avant le clic (A5-09)', () => {
  const endTrial = (orgId: string) => asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: new Date(NOW.getTime() - 86_400_000) }).where('id', '=', orgId).execute());

  it('IA disponible : rien à afficher', async () => {
    const org = await createOrganization(db);
    expect(await aiPauseFor(db, org.ownerId, org.workspaceIds[0] as string, NOW)).toBeNull();
  });

  it('essai terminé : le propriétaire choisit une formule, un membre voit l’abonnement', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const member = await createUser(db, 'membre');
    await addMember(db, ws, member, 'editor');
    await endTrial(org.orgId);
    expect(await aiPauseFor(db, org.ownerId, ws, NOW)).toMatchObject({ action: 'Choisir une formule', href: `/abonnement/${ws}` });
    expect(await aiPauseFor(db, member, ws, NOW)).toMatchObject({ action: 'Voir l’abonnement', href: `/abonnement/${ws}` });
  });

  it('fermeture demandée : seul le propriétaire reçoit le lien pour l’annuler', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const member = await createUser(db, 'membre-fermeture');
    await addMember(db, ws, member, 'editor');
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ status: 'closed' }).where('id', '=', org.orgId).execute());
    expect(await aiPauseFor(db, org.ownerId, ws, NOW)).toMatchObject({ action: 'Annuler la fermeture', href: `/espaces/${ws}` });
    expect(await aiPauseFor(db, member, ws, NOW)).toMatchObject({ action: null, href: null });
  });
});

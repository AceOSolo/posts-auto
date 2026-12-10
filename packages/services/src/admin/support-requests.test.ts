import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SUPPORT_HOURLY_LIMIT, listOpenSupportRequests, markSupportRequestHandled, sendSupportRequest, supportRequestEmail } from './support-requests.ts';

const NOW = new Date('2026-12-10T09:00:00Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
let db: Database;
let admin: string;

beforeAll(async () => {
  db = await openTestDatabase();
  admin = await createUser(db, 'admin');
  await asSystem(db, async (trx) => {
    await trx.insertInto('platform_admins').values({ user_id: admin }).execute();
    await trx.insertInto('user_totp').values({ user_id: admin, secret_encrypted: Buffer.from('x'), confirmed_at: NOW }).execute();
  });
});
afterAll(() => closeTestDatabase(db));

describe('formulaire de contact du support (M14)', () => {
  it('un membre écrit au support de Rostra ; le back-office voit la demande puis la classe', async () => {
    const org = await createOrganization(db, { name: 'Secutop' });
    const ws = org.workspaceIds[0] as string;
    const viewer = await createUser(db, 'lectrice');
    await addMember(db, ws, viewer, 'viewer');

    const receipt = await sendSupportRequest(db, viewer, ws, { topic: 'probleme', message: '  Le planning ne s’affiche pas.  ' }, NOW);
    expect(receipt).toMatchObject({ routedTo: 'rostra', agencyEmails: [], topic: 'probleme', message: 'Le planning ne s’affiche pas.', role: 'viewer', orgName: 'Secutop' });

    const mail = supportRequestEmail(receipt, 'https://rostra.test');
    expect(mail.subject).toBe('Quelque chose ne marche pas — Secutop');
    expect(mail.text).toContain(`https://rostra.test/admin/organisations/${org.orgId}`);
    expect(mail.text).toContain('(lecteur)');
    expect(mail.text).toContain('Le planning ne s’affiche pas.');

    const open = await listOpenSupportRequests(db, admin);
    expect(open.map((r) => r.id)).toContain(receipt.id);
    await markSupportRequestHandled(db, admin, receipt.id, later(30));
    expect((await listOpenSupportRequests(db, admin)).map((r) => r.id)).not.toContain(receipt.id);
    await expect(markSupportRequestHandled(db, admin, receipt.id, later(31))).rejects.toMatchObject({ code: 'demande_support_traitee' });
    await expect(listOpenSupportRequests(db, viewer)).rejects.toThrow();
  });

  it('le contact d’un client d’agence écrit à son agence, jamais au support de Rostra', async () => {
    const agency = await createOrganization(db, { kind: 'agence', name: 'Agence Nord' });
    const ws = agency.workspaceIds[0] as string;
    const contact = await createUser(db, 'contact');
    await addMember(db, ws, contact, 'admin');

    const receipt = await sendSupportRequest(db, contact, ws, { topic: 'facturation', message: 'Combien coûte un compte de plus ?' }, NOW);
    const ownerEmail = await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', agency.ownerId).executeTakeFirstOrThrow());
    expect(receipt.routedTo).toBe('agence');
    expect(receipt.agencyEmails).toEqual([ownerEmail.email]);
    const mail = supportRequestEmail(receipt, 'https://rostra.test');
    expect(mail.text).not.toContain('/admin/');
    expect((await listOpenSupportRequests(db, admin)).map((r) => r.id)).not.toContain(receipt.id);

    // Le propriétaire de l'agence, lui, écrit à Rostra.
    expect((await sendSupportRequest(db, agency.ownerId, ws, { topic: 'question', message: 'Bonjour' }, NOW)).routedTo).toBe('rostra');
  });

  it('refuse un sujet inconnu, un message vide, un espace étranger, et plus de 5 messages par heure', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const stranger = await createUser(db, 'inconnu');
    await expect(sendSupportRequest(db, org.ownerId, ws, { topic: 'autre', message: 'x' }, NOW)).rejects.toMatchObject({ code: 'sujet_support_invalide' });
    await expect(sendSupportRequest(db, org.ownerId, ws, { topic: 'question', message: '   ' }, NOW)).rejects.toMatchObject({ code: 'message_support_requis' });
    await expect(sendSupportRequest(db, stranger, ws, { topic: 'question', message: 'Bonjour' }, NOW)).rejects.toMatchObject({ name: 'NotFoundError' });

    for (let i = 0; i < SUPPORT_HOURLY_LIMIT; i += 1) await sendSupportRequest(db, org.ownerId, ws, { topic: 'idee', message: `Idée ${i}` }, later(i));
    await expect(sendSupportRequest(db, org.ownerId, ws, { topic: 'idee', message: 'Encore une' }, later(10))).rejects.toMatchObject({ code: 'trop_de_demandes_support' });
    expect((await sendSupportRequest(db, org.ownerId, ws, { topic: 'idee', message: 'Une heure après' }, later(61))).routedTo).toBe('rostra');
  });

  it('le HTML de l’e-mail échappe le message', async () => {
    const org = await createOrganization(db);
    const receipt = await sendSupportRequest(db, org.ownerId, org.workspaceIds[0] as string, { topic: 'question', message: '<script>alert(1)</script>' }, NOW);
    expect(supportRequestEmail(receipt, 'https://rostra.test').html).toContain('&lt;script&gt;');
  });
});

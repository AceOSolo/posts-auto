import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError } from '../errors.ts';
import { BrevoMailer } from '../mail/mailer.ts';
import { senderNameFor, setWhiteLabelName, whiteLabelName } from './white-label.ts';

let db: Database;
let agencyOwner: string;
let agencyStaff: string;
let clientContact: string;
let clientWorkspace: string;
let companyOwner: string;
let companyWorkspace: string;

beforeAll(async () => {
  db = await openTestDatabase();
  const agency = await createOrganization(db, { kind: 'agence' });
  agencyOwner = agency.ownerId;
  clientWorkspace = agency.workspaceIds[0] as string;
  agencyStaff = await createUser(db, 'equipe');
  clientContact = await createUser(db, 'client');
  await asSystem(db, (trx) => trx.insertInto('org_members').values({ org_id: agency.orgId, user_id: agencyStaff, role: 'member' }).execute());
  await addMember(db, clientWorkspace, agencyStaff, 'editor');
  await addMember(db, clientWorkspace, clientContact, 'contributor');
  const company = await createOrganization(db);
  companyOwner = company.ownerId;
  companyWorkspace = company.workspaceIds[0] as string;
});
afterAll(() => closeTestDatabase(db));

describe('marque blanche des agences (M12)', () => {
  it('le propriétaire de l’agence choisit le nom ; refus pour une entreprise ou un non-propriétaire', async () => {
    expect(await whiteLabelName(db, agencyOwner, clientWorkspace)).toBeNull();
    await setWhiteLabelName(db, agencyOwner, clientWorkspace, '  Agence Dupont  ');
    expect(await whiteLabelName(db, agencyOwner, clientWorkspace)).toBe('Agence Dupont');
    await expect(setWhiteLabelName(db, agencyOwner, clientWorkspace, 'A')).rejects.toMatchObject({ code: 'marque_blanche_courte' });
    await expect(setWhiteLabelName(db, companyOwner, companyWorkspace, 'X Y')).rejects.toMatchObject({ code: 'marque_blanche_agence' });
    await expect(setWhiteLabelName(db, clientContact, clientWorkspace, 'X Y')).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('le contact du client reçoit le nom de l’agence ; l’équipe de l’agence garde Rostra', async () => {
    expect(await asSystem(db, (trx) => senderNameFor(trx, clientWorkspace, clientContact))).toBe('Agence Dupont');
    expect(await asSystem(db, (trx) => senderNameFor(trx, clientWorkspace, agencyStaff))).toBeNull();
    expect(await asSystem(db, (trx) => senderNameFor(trx, clientWorkspace, agencyOwner))).toBeNull();
    expect(await asSystem(db, (trx) => senderNameFor(trx, companyWorkspace, companyOwner))).toBeNull();
    await setWhiteLabelName(db, agencyOwner, clientWorkspace, '');
    expect(await asSystem(db, (trx) => senderNameFor(trx, clientWorkspace, clientContact))).toBeNull();
  });

  it('l’expéditeur du message remplace le nom par défaut, avec la même adresse', async () => {
    const bodies: unknown[] = [];
    const mailer = new BrevoMailer({ apiKey: 'k', sender: { email: 'notifications@rostra.example', name: 'Rostra' }, fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response('{}', { status: 201 }); } });
    await mailer.send({ to: { email: 'a@b.fr' }, subject: 's', text: 't', html: 'h', senderName: 'Agence Dupont' });
    await mailer.send({ to: { email: 'a@b.fr' }, subject: 's', text: 't', html: 'h' });
    expect(bodies.map((b) => (b as { sender: unknown }).sender)).toEqual([
      { email: 'notifications@rostra.example', name: 'Agence Dupont' },
      { email: 'notifications@rostra.example', name: 'Rostra' },
    ]);
  });
});

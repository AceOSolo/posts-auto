import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError } from '../errors.ts';
import { BrevoMailer } from '../mail/mailer.ts';
import { monthlyReportData, parisMonth, renderMonthlyReportPdf } from '../reporting/monthly.ts';
import { agencyBrandFor, agencyLogo, appBrandFor, darken, senderNameFor, setWhiteLabelBrand, setWhiteLabelName, whiteLabelName, whiteLabelSettings } from './white-label.ts';

/** Un vrai PNG d'un pixel. */
const PNG = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'));
const NOW = new Date('2026-12-10T10:00:00Z');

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

  it('ROL-03 : couleur lisible sous un texte blanc, logo PNG ou JPEG de 300 Ko au plus', async () => {
    await expect(setWhiteLabelBrand(db, agencyOwner, clientWorkspace, { color: '#ffc93c' }, NOW)).rejects.toMatchObject({ code: 'couleur_marque_illisible' });
    await expect(setWhiteLabelBrand(db, agencyOwner, clientWorkspace, { color: 'bleu' }, NOW)).rejects.toMatchObject({ code: 'couleur_marque_invalide' });
    await expect(setWhiteLabelBrand(db, agencyOwner, clientWorkspace, { color: '', logo: new TextEncoder().encode('<svg/>') }, NOW)).rejects.toMatchObject({ code: 'logo_marque_format' });
    await expect(setWhiteLabelBrand(db, agencyOwner, clientWorkspace, { color: '', logo: new Uint8Array(300_001) }, NOW)).rejects.toMatchObject({ code: 'logo_marque_trop_lourd' });
    await expect(setWhiteLabelBrand(db, clientContact, clientWorkspace, { color: '#0b4f6c' }, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(setWhiteLabelBrand(db, companyOwner, companyWorkspace, { color: '#0b4f6c' }, NOW)).rejects.toMatchObject({ code: 'marque_blanche_agence' });

    await setWhiteLabelBrand(db, agencyOwner, clientWorkspace, { color: ' #0B4F6C ', logo: PNG }, NOW);
    const settings = await whiteLabelSettings(db, agencyOwner, clientWorkspace);
    expect(settings).toMatchObject({ color: '#0b4f6c' });
    expect(settings.logoVersion).toMatch(/^[0-9a-f]{12}$/);
    expect(await agencyLogo(db, settings.orgId)).toMatchObject({ type: 'image/png', version: settings.logoVersion });
    // Changer la couleur seule garde le logo.
    await setWhiteLabelBrand(db, agencyOwner, clientWorkspace, { color: '#13715f' }, NOW);
    expect((await whiteLabelSettings(db, agencyOwner, clientWorkspace)).logoVersion).toBe(settings.logoVersion);
    expect(darken('#13715f')).toBe('#0f5a4c');
  });

  it('ROL-03 : le contact du client voit la marque de l’agence ; l’équipe de l’agence et les entreprises gardent Rostra', async () => {
    const brand = await asSystem(db, (trx) => agencyBrandFor(trx, clientWorkspace, clientContact));
    expect(brand).toMatchObject({ color: '#13715f', colorDark: '#0f5a4c' });
    expect(brand?.logoVersion).not.toBeNull();
    expect(await asSystem(db, (trx) => agencyBrandFor(trx, clientWorkspace, agencyStaff))).toBeNull();
    expect(await asSystem(db, (trx) => agencyBrandFor(trx, clientWorkspace, agencyOwner))).toBeNull();
    expect(await asSystem(db, (trx) => agencyBrandFor(trx, companyWorkspace, companyOwner))).toBeNull();

    expect((await appBrandFor(db, clientContact))?.color).toBe('#13715f');
    expect(await appBrandFor(db, agencyStaff)).toBeNull();
    expect(await appBrandFor(db, agencyOwner)).toBeNull();
    // Contact de deux organisations : aucune marque n'est imposée.
    const other = await createUser(db, 'deux-casquettes');
    await addMember(db, clientWorkspace, other, 'viewer');
    expect((await appBrandFor(db, other))?.name).toBeDefined();
    await addMember(db, companyWorkspace, other, 'viewer');
    expect(await appBrandFor(db, other)).toBeNull();
  });

  it('R-M12-c : le rapport mensuel du client porte le logo et le nom de l’agence', async () => {
    const { start, end } = parisMonth(NOW);
    const data = await asSystem(db, (trx) => monthlyReportData(trx, clientWorkspace, start, end));
    expect(data.brand).toMatchObject({ color: '#13715f', logo: { type: 'image/png' } });
    const pdf = Buffer.from(await renderMonthlyReportPdf(data)).toString('latin1');
    expect(pdf).toContain('/Subtype /Image');
    const plain = await asSystem(db, (trx) => monthlyReportData(trx, companyWorkspace, start, end));
    expect(plain.brand).toBeNull();
    expect(Buffer.from(await renderMonthlyReportPdf(plain)).toString('latin1')).not.toContain('/Subtype /Image');

    await setWhiteLabelBrand(db, agencyOwner, clientWorkspace, { color: '', removeLogo: true }, NOW);
    expect((await whiteLabelSettings(db, agencyOwner, clientWorkspace)).logoVersion).toBeNull();
    // Rien de réglé : le rapport redevient celui de Rostra.
    expect((await asSystem(db, (trx) => monthlyReportData(trx, clientWorkspace, start, end))).brand).toBeNull();
  });
});

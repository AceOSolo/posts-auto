import { type RowTarget } from '@posts-auto/core';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError, RefusedError } from '../errors.ts';
import { runSheetSyncs, sheetSyncStatus, startSheetSync, stopSheetSync } from './sheet-sync.ts';

// Jeudi 10 décembre 2026 : semaine en cours S50 (lundi 7 décembre).
const NOW = new Date('2026-12-10T09:00:00Z');
const URL = 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit#gid=0';
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);

let db: Database;
let workspaceId: string;
let owner: string;
let contributor: string;
let jp: string;
let sheet: string;
const fetchSheet = async () => sheet;

const contents = async () =>
  (await asSystem(db, (trx) => trx.selectFrom('planning_cells').select(['content', 'week_start']).where('workspace_id', '=', workspaceId).orderBy('week_start').orderBy('content').execute())).map(
    (c) => `${c.week_start} ${c.content}`,
  );

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  workspaceId = org.workspaceIds[0] as string;
  owner = org.ownerId;
  contributor = await createUser(db, 'contributeur');
  await addMember(db, workspaceId, contributor, 'contributor');
  jp = await createAccount(db, workspaceId, { display_name: 'Jean-Pierre' });
});
afterAll(() => closeTestDatabase(db));

describe('synchronisation avec la feuille Google Sheets (PLA-06)', () => {
  const targets = () =>
    new Map<string, RowTarget>([
      ['Jean-Pierre', { kind: 'account', accountId: jp }],
      ['Salons', { kind: 'event', label: 'Salons' }],
    ]);

  it('activée à l’import par une personne qui gère le planning', async () => {
    sheet = ['Ligne,S49,S50,S51,S52', 'Jean-Pierre,Ancien,Sujet A,,', 'Salons,,,Salon X,', 'Page,Ignorée,,,'].join('\n');
    await expect(startSheetSync(db, contributor, workspaceId, { url: URL, year: 2026, targets: targets(), csv: sheet }, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(startSheetSync(db, owner, workspaceId, { url: 'https://exemple.fr/feuille', year: 2026, targets: targets(), csv: sheet }, NOW)).rejects.toMatchObject({ code: 'feuille_invalide' });
    await startSheetSync(db, owner, workspaceId, { url: URL, year: 2026, targets: targets(), csv: sheet }, NOW);
    expect(await sheetSyncStatus(db, contributor, workspaceId)).toEqual({ url: URL, lastSyncedAt: NOW, lastCreated: 0, lastError: null, unmappedRows: [] });
    // Lue au plus une fois par heure.
    expect(await runSheetSyncs(db, hours(0.5), fetchSheet)).toEqual({ read: 0, created: 0, failed: 0 });
  });

  it('les nouvelles cases arrivent ; une case déjà vue ou passée n’est pas reprise ; une ligne nouvelle est signalée', async () => {
    sheet = [
      'Ligne,S49,S50,S51,S52',
      'Jean-Pierre,Ancien,Sujet A modifié,Sujet B,Sujet C',
      'Salons,Vieux salon,,Salon X,',
      'Page,Ignorée,,Page S51,',
      'Nouvelle ligne,,Sujet X,,',
    ].join('\n');
    expect(await runSheetSyncs(db, hours(1), fetchSheet)).toEqual({ read: 1, created: 2, failed: 0 });
    expect(await contents()).toEqual(['2026-12-14 Sujet B', '2026-12-21 Sujet C']);
    expect(await sheetSyncStatus(db, owner, workspaceId)).toMatchObject({ lastSyncedAt: hours(1), lastCreated: 2, lastError: null, unmappedRows: ['Nouvelle ligne'] });

    // Supprimé dans Rostra : la feuille ne le recrée pas.
    await asSystem(db, (trx) => trx.deleteFrom('planning_cells').where('workspace_id', '=', workspaceId).where('content', '=', 'Sujet B').execute());
    expect(await runSheetSyncs(db, hours(2), fetchSheet)).toEqual({ read: 1, created: 0, failed: 0 });
    expect(await contents()).toEqual(['2026-12-21 Sujet C']);

    // En-têtes de colonne retouchés : les cases restent les mêmes, rien n'est recréé.
    sheet = sheet.replace('Ligne,S49,S50,S51,S52', 'Ligne,S49,S50,S51 (Noël),S52');
    expect(await runSheetSyncs(db, hours(3), fetchSheet)).toEqual({ read: 1, created: 0, failed: 0 });
    expect(await contents()).toEqual(['2026-12-21 Sujet C']);
  });

  it('une feuille devenue privée est signalée, puis reprise quand elle se lit de nouveau', async () => {
    const privee = async () => {
      throw new RefusedError('feuille_privee', 'privée');
    };
    expect(await runSheetSyncs(db, hours(5), privee)).toEqual({ read: 0, created: 0, failed: 1 });
    expect((await sheetSyncStatus(db, owner, workspaceId))?.lastError).toBe('feuille_privee');
    sheet = `${sheet}\nJean-Pierre,,,,`;
    expect((await runSheetSyncs(db, hours(6), fetchSheet)).failed).toBe(0);
    expect((await sheetSyncStatus(db, owner, workspaceId))?.lastError).toBeNull();
  });

  it('arrêtée par une personne qui gère le planning', async () => {
    await expect(stopSheetSync(db, contributor, workspaceId, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await stopSheetSync(db, owner, workspaceId, NOW);
    expect(await sheetSyncStatus(db, owner, workspaceId)).toBeNull();
    expect(await runSheetSyncs(db, hours(10), fetchSheet)).toEqual({ read: 0, created: 0, failed: 0 });
  });
});

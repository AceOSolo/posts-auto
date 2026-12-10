import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError, NotFoundError } from '../errors.ts';
import {
  type RowKey,
  addPlanningEntry,
  cellKey,
  deletePlanningEntry,
  getPlanningCell,
  importPlanning,
  movePlanningEntry,
  parseRowKey,
  planningGrid,
  rowKeyToString,
  setAsidePlanningEntry,
  updatePlanningEntry,
  weekInventory,
} from './planning.ts';
import { deleteEvent, deleteSubject, importSubjects, listEvents, listSubjects, placeSubject, saveEvent, saveSubject } from './subjects-events.ts';

let db: Database;
let workspaceId: string;
let otherWorkspace: string;
let jp: string; // compte « Jean-Pierre »
let page: string; // compte « Secutop »
let foreignAccount: string;
const people = { editor: '', contributor: '', viewer: '', stranger: '' };
// Lundi 16 novembre 2026, 10h00 à Paris.
const NOW = new Date('2026-11-16T09:00:00Z');
const W47 = '2026-11-16';
const W48 = '2026-11-23';

beforeAll(async () => {
  db = await openTestDatabase();
  workspaceId = (await createOrganization(db)).workspaceIds[0] as string;
  otherWorkspace = (await createOrganization(db)).workspaceIds[0] as string;
  for (const name of Object.keys(people) as (keyof typeof people)[]) people[name] = await createUser(db, name);
  await addMember(db, workspaceId, people.editor, 'editor');
  await addMember(db, workspaceId, people.contributor, 'contributor');
  await addMember(db, workspaceId, people.viewer, 'viewer');
  await addMember(db, otherWorkspace, people.stranger, 'admin');
  jp = await createAccount(db, workspaceId, { display_name: 'Jean-Pierre' });
  page = await createAccount(db, workspaceId, { display_name: 'Secutop', kind: 'page' });
  foreignAccount = await createAccount(db, otherWorkspace);
});
afterAll(() => closeTestDatabase(db));

const jpRow: RowKey = { kind: 'account', accountId: '' };
const row = (): RowKey => ({ ...jpRow, accountId: jp });

describe('lignes du planning', () => {
  it('se lisent et s’écrivent dans une adresse', () => {
    expect(parseRowKey(rowKeyToString({ kind: 'event', label: 'Salons : 2027' }))).toEqual({ kind: 'event', label: 'Salons : 2027' });
    expect(parseRowKey(`compte:${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`)).toMatchObject({ kind: 'account' });
    expect(parseRowKey('compte:pas-un-id')).toBeNull();
    expect(parseRowKey('autre:x')).toBeNull();
  });
});

describe('cases et sujets (PLA-01, PLA-02, PLA-07)', () => {
  it('l’éditeur ajoute plusieurs sujets à une case ; la vue montre les comptes et les lignes libres', async () => {
    await addPlanningEntry(db, people.editor, workspaceId, row(), W47, 'Webinaire DUERP', NOW);
    await addPlanningEntry(db, people.editor, workspaceId, row(), W47, ' Témoignage client ', NOW);
    await addPlanningEntry(db, people.editor, workspaceId, { kind: 'event', label: 'Salons' }, W48, 'Preventica', NOW);
    const grid = await planningGrid(db, people.viewer, workspaceId, { weeks: 4 }, NOW);
    expect(grid.currentWeek).toBe(W47);
    expect(grid.weeks.map((w) => [w.weekStart, w.isoWeek])).toEqual([
      [W47, 47],
      [W48, 48],
      ['2026-11-30', 49],
      ['2026-12-07', 50],
    ]);
    expect(grid.rows.map((r) => r.label)).toEqual(['Jean-Pierre', 'Secutop', 'Salons']);
    expect(grid.entries[cellKey(row(), W47)]?.map((e) => [e.position, e.content, e.status.state])).toEqual([
      [1, 'Webinaire DUERP', 'planned'],
      [2, 'Témoignage client', 'planned'],
    ]);
    expect(grid.canEdit).toBe(false);
  });

  it('l’état d’un sujet suit son post ; un sujet rédigé ne se supprime pas, il se met de côté', async () => {
    const cell = await getPlanningCell(db, people.editor, workspaceId, row(), W47);
    const first = cell.entries[0];
    if (first === undefined) throw new Error('sujet manquant');
    const postId = await createPost(db, workspaceId, jp, { planning_cell_id: first.id, status: 'valide' });
    const after = await getPlanningCell(db, people.editor, workspaceId, row(), W47);
    expect(after.entries[0]).toMatchObject({ status: { state: 'validated' }, posts: [{ id: postId, status: 'valide' }] });

    await expect(deletePlanningEntry(db, people.editor, workspaceId, first.id, NOW)).rejects.toMatchObject({ code: 'sujet_deja_redige' });
    await setAsidePlanningEntry(db, people.editor, workspaceId, first.id, 'Reporté en janvier', NOW);
    expect((await getPlanningCell(db, people.editor, workspaceId, row(), W47)).entries[0]).toMatchObject({ setAsideReason: 'Reporté en janvier', status: { state: 'set_aside' } });
    await setAsidePlanningEntry(db, people.editor, workspaceId, first.id, null, NOW);
    expect((await getPlanningCell(db, people.editor, workspaceId, row(), W47)).entries[0]?.status.state).toBe('validated');
    await expect(setAsidePlanningEntry(db, people.editor, workspaceId, first.id, '  ', NOW)).rejects.toMatchObject({ code: 'motif_requis' });
  });

  it('modifier et supprimer un sujet pas encore rédigé', async () => {
    const id = await addPlanningEntry(db, people.editor, workspaceId, row(), W48, 'Brouillon de sujet', NOW);
    await updatePlanningEntry(db, people.editor, workspaceId, id, 'Sujet précisé', NOW);
    expect((await getPlanningCell(db, people.editor, workspaceId, row(), W48)).entries.map((e) => e.content)).toContain('Sujet précisé');
    await deletePlanningEntry(db, people.editor, workspaceId, id, NOW);
    expect((await getPlanningCell(db, people.editor, workspaceId, row(), W48)).entries.map((e) => e.content)).not.toContain('Sujet précisé');
  });

  it('droits et contrôles : contributeur, autre client, semaine invalide, compte étranger', async () => {
    await expect(addPlanningEntry(db, people.contributor, workspaceId, row(), W47, 'x', NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(planningGrid(db, people.stranger, workspaceId, {}, NOW)).rejects.toBeInstanceOf(NotFoundError);
    await expect(addPlanningEntry(db, people.editor, workspaceId, row(), '2026-11-17', 'x', NOW)).rejects.toMatchObject({ code: 'semaine_invalide' });
    await expect(addPlanningEntry(db, people.editor, workspaceId, { kind: 'account', accountId: foreignAccount }, W47, 'x', NOW)).rejects.toBeInstanceOf(NotFoundError);
    await expect(getPlanningCell(db, people.editor, workspaceId, row(), '2026-11-18')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('inventaire de la semaine (PLA-08) : semaines en cours et suivante, sujets sans post d’abord', async () => {
    const { weeks, items } = await weekInventory(db, people.contributor, workspaceId, NOW);
    expect(weeks).toEqual([W47, W48]);
    expect(items[0]?.status.state).toBe('planned');
    expect(items.map((i) => i.label)).toEqual(expect.arrayContaining(['Jean-Pierre', 'Salons']));
    expect(items.at(-1)?.status.state).toBe('validated');
  });
});

describe('posts rédigés hors du planning', () => {
  const WEEK = '2027-05-03';
  const at = (day: string) => new Date(`${day}T10:00:00Z`);

  it('la grille les montre à leur semaine, avec leur état, sans doublon ni post remplacé', async () => {
    const free = await createPost(db, workspaceId, jp, { body: 'Texte de la première rédaction.', source_note: 'Sujet choisi par l’IA', status: 'a_valider', scheduled_at: at('2027-05-04'), week_start: WEEK });
    const published = await createPost(db, workspaceId, page, { body: 'Première ligne du post publié.\n\nSuite.', source_note: null, status: 'publie', published_at: at('2027-05-05'), published_manually: true, scheduled_at: at('2027-05-05'), week_start: WEEK });
    const failed = await createPost(db, workspaceId, jp, { body: 'Texte en échec.', source_note: 'Sujet en échec', status: 'erreur', scheduled_at: at('2027-05-06'), week_start: WEEK });
    const replaced = await createPost(db, workspaceId, jp, { body: 'Ancienne version.', status: 'remplace', scheduled_at: at('2027-05-04'), week_start: WEEK });
    const refused = await createPost(db, workspaceId, jp, { body: 'Refusé.', status: 'refuse', scheduled_at: at('2027-05-07'), week_start: WEEK });
    const cell = await addPlanningEntry(db, people.editor, workspaceId, row(), WEEK, 'Sujet du planning', NOW);
    const fromCell = await createPost(db, workspaceId, jp, { body: 'Issu du sujet.', planning_cell_id: cell, status: 'a_valider', scheduled_at: at('2027-05-07'), week_start: WEEK });
    await createPost(db, otherWorkspace, foreignAccount, { body: 'Autre client.', status: 'a_valider', scheduled_at: at('2027-05-04'), week_start: WEEK });

    // Un lecteur voit la même grille que l'équipe.
    const grid = await planningGrid(db, people.viewer, workspaceId, { from: WEEK, weeks: 1 }, NOW);
    const jpPosts = grid.posts[cellKey(row(), WEEK)] ?? [];
    expect(jpPosts.map((p) => [p.id, p.status, p.title, p.cell.state, p.cell.needsAttention])).toEqual([
      [free, 'a_valider', 'Sujet choisi par l’IA', 'drafted', false],
      [failed, 'erreur', 'Sujet en échec', 'drafted', true],
    ]);
    const pagePosts = grid.posts[cellKey({ kind: 'account', accountId: page }, WEEK)] ?? [];
    expect(pagePosts).toMatchObject([{ id: published, status: 'publie', title: 'Première ligne du post publié.', cell: { state: 'published' } }]);
    const shown = Object.values(grid.posts).flat().map((p) => p.id);
    for (const hidden of [replaced, refused, fromCell]) expect(shown).not.toContain(hidden);
    expect(grid.entries[cellKey(row(), WEEK)]?.[0]?.posts.map((p) => p.id)).toEqual([fromCell]);
  });

  it('le filtre par compte et la période s’appliquent aussi aux posts', async () => {
    const onlyPage = await planningGrid(db, people.editor, workspaceId, { from: WEEK, weeks: 1, accountId: page }, NOW);
    expect(onlyPage.posts[cellKey(row(), WEEK)]).toBeUndefined();
    expect(onlyPage.posts[cellKey({ kind: 'account', accountId: page }, WEEK)]).toHaveLength(1);
    const before = await planningGrid(db, people.editor, workspaceId, { from: '2027-04-26', weeks: 1 }, NOW);
    expect(before.posts).toEqual({});
  });

  it('un post du dimanche soir à Paris reste dans sa semaine', async () => {
    const week = '2027-06-07';
    const sunday = await createPost(db, workspaceId, jp, { body: 'Dimanche soir.', status: 'valide', scheduled_at: new Date('2027-06-13T21:30:00Z'), week_start: week });
    expect((await planningGrid(db, people.editor, workspaceId, { from: week, weeks: 1 }, NOW)).posts[cellKey(row(), week)]?.map((p) => p.id)).toContain(sunday);
    expect((await planningGrid(db, people.editor, workspaceId, { from: '2027-06-14', weeks: 1 }, NOW)).posts).toEqual({});
  });
});

describe('double clic et déplacement (A3-10, A3-17)', () => {
  const SUBMISSION = '33333333-3333-4333-8333-333333333333';
  const FAR = '2027-02-01';
  const contents = async (week: string) => (await getPlanningCell(db, people.editor, workspaceId, row(), week)).entries.map((e) => e.content);

  it('double clic sur « Ajouter » : un seul sujet', async () => {
    const send = () => addPlanningEntry(db, people.editor, workspaceId, row(), FAR, 'Sujet double clic', NOW, { submission: SUBMISSION });
    const [a, b] = await Promise.all([send(), send()]);
    expect(a).toBe(b);
    expect((await contents(FAR)).filter((c) => c === 'Sujet double clic')).toHaveLength(1);
    // Sans jeton (import, autre chemin) : deux ajouts restent deux ajouts.
    await addPlanningEntry(db, people.editor, workspaceId, row(), FAR, 'Sujet répété', NOW);
    await addPlanningEntry(db, people.editor, workspaceId, row(), FAR, 'Sujet répété', NOW);
    expect((await contents(FAR)).filter((c) => c === 'Sujet répété')).toHaveLength(2);
  });

  it('un sujet pas encore rédigé se déplace, et prend sa place à la fin de la case', async () => {
    const id = await addPlanningEntry(db, people.editor, workspaceId, row(), '2027-02-08', 'Sujet à déplacer', NOW);
    await movePlanningEntry(db, people.editor, workspaceId, id, FAR, NOW);
    expect(await contents('2027-02-08')).not.toContain('Sujet à déplacer');
    expect((await contents(FAR)).at(-1)).toBe('Sujet à déplacer');
    await expect(movePlanningEntry(db, people.editor, workspaceId, id, '2027-02-02', NOW)).rejects.toMatchObject({ code: 'semaine_invalide' });
    await expect(movePlanningEntry(db, people.editor, workspaceId, id, '2026-11-09', NOW)).rejects.toMatchObject({ code: 'semaine_passee' });
    await expect(movePlanningEntry(db, people.contributor, workspaceId, id, FAR, NOW)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('un sujet déjà rédigé suit son post : la grille le montre à la semaine réelle du post', async () => {
    const week = '2027-03-01';
    const moved = '2027-03-15';
    const id = await addPlanningEntry(db, people.editor, workspaceId, row(), week, 'Sujet rédigé', NOW);
    const post = await createPost(db, workspaceId, jp, { planning_cell_id: id, scheduled_at: new Date('2027-03-02T11:00:00Z'), week_start: week });
    await expect(movePlanningEntry(db, people.editor, workspaceId, id, moved, NOW)).rejects.toMatchObject({ code: 'sujet_suit_son_post' });

    await asSystem(db, (trx) => trx.updateTable('posts').set({ scheduled_at: new Date('2027-03-16T11:00:00Z') }).where('id', '=', post).execute());
    const grid = await planningGrid(db, people.editor, workspaceId, { from: week, weeks: 4 }, NOW);
    expect(grid.entries[cellKey(row(), week)]?.map((e) => e.id) ?? []).not.toContain(id);
    expect(grid.entries[cellKey(row(), moved)]?.map((e) => e.id)).toContain(id);
    expect(await contents(week)).not.toContain('Sujet rédigé');
    expect(await contents(moved)).toContain('Sujet rédigé');
    // Un post parti hors de la période affichée n'y apparaît plus.
    const before = await planningGrid(db, people.editor, workspaceId, { from: week, weeks: 2 }, NOW);
    expect(Object.values(before.entries).flat().map((e) => e.id)).not.toContain(id);

    // Un post refusé ne fixe plus la place : le sujet revient à sa semaine prévue.
    await asSystem(db, (trx) => trx.updateTable('posts').set({ status: 'refuse' }).where('id', '=', post).execute());
    expect(await contents(week)).toContain('Sujet rédigé');
  });
});

describe('import du planning (PLA-05)', () => {
  it('crée les sujets, sans doublon ni compte étranger', async () => {
    const entries = [
      { rowKind: 'account' as const, accountId: page, rowLabel: null, weekStart: W48, content: 'Offre SST', sourceRef: 'Page | S48', sheetRow: 'Page' },
      { rowKind: 'account' as const, accountId: page, rowLabel: null, weekStart: W48, content: 'offre sst ', sourceRef: 'Page | S48', sheetRow: 'Page' },
      { rowKind: 'account' as const, accountId: foreignAccount, rowLabel: null, weekStart: W48, content: 'Intrus', sourceRef: 'x', sheetRow: 'x' },
      { rowKind: 'channel' as const, accountId: null, rowLabel: 'Newsletter', weekStart: W48, content: 'Lettre de décembre', sourceRef: 'Newsletter | S48', sheetRow: 'Newsletter' },
    ];
    expect(await importPlanning(db, people.editor, workspaceId, entries, NOW)).toEqual({ created: 2, skipped: 2 });
    expect(await importPlanning(db, people.editor, workspaceId, entries, NOW)).toEqual({ created: 0, skipped: 4 });
    await expect(importPlanning(db, people.contributor, workspaceId, entries, NOW)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('banque de sujets (PLA-03)', () => {
  it('sujets du compte et sujets communs ; placement dans une case ; import sans doublon', async () => {
    const own = await saveSubject(db, people.editor, workspaceId, null, { accountId: jp, subject: 'Former ses salariés', theme: 'SST', angle: null, format: null, offer: null, audience: null }, NOW);
    await saveSubject(db, people.editor, workspaceId, null, { accountId: null, subject: 'Sujet commun', theme: null, angle: null, format: null, offer: null, audience: null }, NOW);
    await saveSubject(db, people.editor, workspaceId, null, { accountId: page, subject: 'Sujet de la page', theme: null, angle: null, format: null, offer: null, audience: null }, NOW);
    expect((await listSubjects(db, people.viewer, workspaceId, jp)).subjects.map((s) => s.subject)).toEqual(['Former ses salariés', 'Sujet commun']);

    const cellId = await placeSubject(db, people.editor, workspaceId, own, jp, W48, NOW);
    expect((await getPlanningCell(db, people.editor, workspaceId, row(), W48)).entries.find((e) => e.id === cellId)).toMatchObject({ content: 'Former ses salariés', subjectId: own });
    await expect(placeSubject(db, people.editor, workspaceId, own, page, W48, NOW)).rejects.toMatchObject({ code: 'autre_compte' });

    await createPost(db, workspaceId, jp, { subject_id: own, scheduled_at: new Date('2026-11-26T11:00:00Z'), week_start: W48 });
    expect((await listSubjects(db, people.editor, workspaceId, jp)).subjects.find((s) => s.id === own)?.used).toBe(true);

    const rows = [
      { subject: 'Former ses salariés', theme: null, angle: null, format: null, offer: null, audience: null, published: false, sourceRef: 'ligne 2' },
      { subject: 'Prévenir les TMS', theme: 'TMS', angle: null, format: null, offer: null, audience: null, published: true, sourceRef: 'ligne 3' },
    ];
    expect(await importSubjects(db, people.editor, workspaceId, jp, rows, NOW)).toEqual({ created: 1, skipped: 1 });
    expect((await listSubjects(db, people.editor, workspaceId, jp)).subjects.find((s) => s.subject === 'Prévenir les TMS')?.published).toBe(true);
  });

  it('modification, suppression, contrôles', async () => {
    const id = await saveSubject(db, people.editor, workspaceId, null, { accountId: null, subject: 'À supprimer', theme: null, angle: null, format: null, offer: null, audience: null }, NOW);
    await saveSubject(db, people.editor, workspaceId, id, { accountId: null, subject: 'Renommé', theme: 'X', angle: null, format: null, offer: null, audience: null }, NOW);
    expect((await listSubjects(db, people.editor, workspaceId)).subjects.find((s) => s.id === id)?.subject).toBe('Renommé');
    await deleteSubject(db, people.editor, workspaceId, id, NOW);
    await expect(deleteSubject(db, people.editor, workspaceId, id, NOW)).rejects.toBeInstanceOf(NotFoundError);
    await expect(saveSubject(db, people.editor, workspaceId, null, { accountId: foreignAccount, subject: 'x', theme: null, angle: null, format: null, offer: null, audience: null }, NOW)).rejects.toMatchObject({ code: 'compte_inconnu' });
    await expect(saveSubject(db, people.contributor, workspaceId, null, { accountId: null, subject: 'x', theme: null, angle: null, format: null, offer: null, audience: null }, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(saveSubject(db, people.editor, workspaceId, null, { accountId: null, subject: ' ', theme: null, angle: null, format: null, offer: null, audience: null }, NOW)).rejects.toMatchObject({ code: 'sujet_requis' });
  });
});

describe('événements (PLA-04)', () => {
  it('ajout avec ses comptes, relais visibles, modification, suppression', async () => {
    const id = await saveEvent(db, people.editor, workspaceId, null, { title: 'Preventica', startsOn: '2026-12-08', endsOn: '2026-12-10', link: 'https://preventica.com', accountIds: [jp, page, jp] }, NOW);
    const relay = await createPost(db, workspaceId, page, { event_id: id, origin: 'event', scheduled_at: new Date('2026-12-01T11:00:00Z'), week_start: '2026-11-30' });
    const { events, canEdit } = await listEvents(db, people.viewer, workspaceId, W47);
    expect(canEdit).toBe(false);
    expect(events.find((e) => e.id === id)).toMatchObject({ title: 'Preventica', endsOn: '2026-12-10', relays: [{ postId: relay, accountId: page }] });
    expect(new Set(events.find((e) => e.id === id)?.accountIds)).toEqual(new Set([jp, page]));

    await saveEvent(db, people.editor, workspaceId, id, { title: 'Preventica Paris', startsOn: '2026-12-08', accountIds: [page] }, NOW);
    expect((await listEvents(db, people.editor, workspaceId)).events.find((e) => e.id === id)).toMatchObject({ title: 'Preventica Paris', endsOn: null, accountIds: [page] });
    // Un événement terminé n'est plus listé à partir d'une date postérieure.
    expect((await listEvents(db, people.editor, workspaceId, '2026-12-09')).events.map((e) => e.id)).not.toContain(id);
    await deleteEvent(db, people.editor, workspaceId, id, NOW);
    expect((await listEvents(db, people.editor, workspaceId)).events.map((e) => e.id)).not.toContain(id);
  });

  it('contrôle des dates et des comptes', async () => {
    const base = { title: 'Salon', accountIds: [] };
    await expect(saveEvent(db, people.editor, workspaceId, null, { ...base, startsOn: '2026-02-30' }, NOW)).rejects.toMatchObject({ code: 'date_invalide' });
    await expect(saveEvent(db, people.editor, workspaceId, null, { ...base, startsOn: '2026-12-08', endsOn: '2026-12-01' }, NOW)).rejects.toMatchObject({ code: 'date_fin_invalide' });
    await expect(saveEvent(db, people.editor, workspaceId, null, { ...base, startsOn: '2026-12-08', accountIds: [foreignAccount] }, NOW)).rejects.toMatchObject({ code: 'compte_inconnu' });
    await expect(saveEvent(db, people.editor, workspaceId, null, { ...base, title: '', startsOn: '2026-12-08' }, NOW)).rejects.toMatchObject({ code: 'titre_requis' });
  });

  it('un nouvel événement déjà passé est refusé ; le jour même et un rendez-vous récurrent restent acceptés (A3-22)', async () => {
    const base = { title: 'Salon passé', accountIds: [] };
    await expect(saveEvent(db, people.editor, workspaceId, null, { ...base, startsOn: '2026-01-10' }, NOW)).rejects.toMatchObject({ code: 'evenement_date_passee' });
    await expect(saveEvent(db, people.editor, workspaceId, null, { ...base, startsOn: '2026-11-01', endsOn: '2026-11-15' }, NOW)).rejects.toMatchObject({ code: 'evenement_date_passee' });
    const ongoing = await saveEvent(db, people.editor, workspaceId, null, { ...base, title: 'Salon en cours', startsOn: '2026-11-10', endsOn: '2026-11-16' }, NOW);
    await deleteEvent(db, people.editor, workspaceId, ongoing, NOW);
    const today = await saveEvent(db, people.editor, workspaceId, null, { ...base, title: 'Salon du jour', startsOn: '2026-11-16' }, NOW);
    await deleteEvent(db, people.editor, workspaceId, today, NOW);
    const yearly = await saveEvent(db, people.editor, workspaceId, null, { ...base, title: 'Anniversaire', startsOn: '2026-01-10', recurrence: 'yearly' }, NOW);
    await deleteEvent(db, people.editor, workspaceId, yearly, NOW);
  });

  it('un lien qui n’est pas http ou https est refusé (A3-24)', async () => {
    await expect(saveEvent(db, people.editor, workspaceId, null, { title: 'Salon', startsOn: '2026-12-08', link: 'javascript:alert(1)', accountIds: [] }, NOW)).rejects.toMatchObject({ code: 'lien_invalide' });
  });

  it('double clic sur « Ajouter » un événement ou un sujet de banque : un seul ajout', async () => {
    const submission = '44444444-4444-4444-8444-444444444444';
    const event = () => saveEvent(db, people.editor, workspaceId, null, { title: 'Événement unique', startsOn: '2026-12-20', accountIds: [] }, NOW, { submission });
    const [a, b] = await Promise.all([event(), event()]);
    expect(a).toBe(b);
    expect((await listEvents(db, people.editor, workspaceId)).events.filter((e) => e.title === 'Événement unique')).toHaveLength(1);
    await deleteEvent(db, people.editor, workspaceId, a, NOW);
    const subject = () => saveSubject(db, people.editor, workspaceId, null, { accountId: null, subject: 'Sujet unique', theme: null, angle: null, format: null, offer: null, audience: null }, NOW, { submission });
    const [c, d] = await Promise.all([subject(), subject()]);
    expect(c).toBe(d);
    expect((await listSubjects(db, people.editor, workspaceId)).subjects.filter((s) => s.subject === 'Sujet unique')).toHaveLength(1);
    await deleteSubject(db, people.editor, workspaceId, c, NOW);
  });
});

describe('isolation', () => {
  it('aucun sujet, événement ou ligne d’un autre client n’apparaît', async () => {
    const grid = await planningGrid(db, people.stranger, otherWorkspace, {}, NOW);
    expect(Object.keys(grid.entries)).toEqual([]);
    expect((await listSubjects(db, people.stranger, otherWorkspace)).subjects).toEqual([]);
    expect((await listEvents(db, people.stranger, otherWorkspace)).events).toEqual([]);
    await asSystem(db, async (trx) => {
      const count = await trx.selectFrom('planning_cells').select('id').where('workspace_id', '=', otherWorkspace).execute();
      expect(count).toEqual([]);
    });
  });
});

describe('rendez-vous récurrents (EDI-08)', () => {
  it('récurrence contrôlée ; un modèle passé reste listé ; le modifier recrée les occurrences à venir non relayées', async () => {
    await expect(
      saveEvent(db, people.editor, workspaceId, null, { title: 'x', startsOn: '2026-10-01', recurrence: 'daily' as 'weekly', accountIds: [] }, NOW),
    ).rejects.toMatchObject({ code: 'recurrence_invalide' });
    await expect(
      saveEvent(db, people.editor, workspaceId, null, { title: 'x', startsOn: '2026-10-01', recurrence: 'monthly', recurrenceUntil: '2026-09-01', accountIds: [] }, NOW),
    ).rejects.toMatchObject({ code: 'date_fin_invalide' });

    const root = await saveEvent(db, people.editor, workspaceId, null, { title: 'Webinaire mensuel', startsOn: '2026-10-01', recurrence: 'monthly', accountIds: [jp] }, NOW);
    const occurrence = async (date: string) =>
      asSystem(db, (trx) => trx.insertInto('events').values({ workspace_id: workspaceId, title: 'Webinaire mensuel', starts_on: date, series_id: root }).returning('id').executeTakeFirstOrThrow());
    const relayed = await occurrence('2026-12-01');
    const notYet = await occurrence('2027-01-01');
    await createPost(db, workspaceId, jp, { event_id: relayed.id, origin: 'event', scheduled_at: new Date('2026-11-27T11:00:00Z'), week_start: '2026-11-23' });

    const listed = (await listEvents(db, people.viewer, workspaceId, W47)).events;
    expect(listed.find((e) => e.id === root)).toMatchObject({ recurrence: 'monthly', seriesId: null });
    expect(listed.find((e) => e.id === relayed.id)).toMatchObject({ seriesId: root, recurrence: 'none' });

    await saveEvent(db, people.editor, workspaceId, root, { title: 'Webinaire du mois', startsOn: '2026-10-01', recurrence: 'monthly', accountIds: [jp, page] }, NOW);
    const remaining = await asSystem(db, (trx) => trx.selectFrom('events').select('id').where('series_id', '=', root).execute());
    expect(remaining.map((r) => r.id)).toEqual([relayed.id]);
    expect(remaining.map((r) => r.id)).not.toContain(notYet.id);
    // Une occurrence modifiée ne devient pas récurrente.
    await saveEvent(db, people.editor, workspaceId, relayed.id, { title: 'Webinaire de décembre', startsOn: '2026-12-01', recurrence: 'monthly', accountIds: [jp] }, NOW);
    expect((await listEvents(db, people.editor, workspaceId)).events.find((e) => e.id === relayed.id)?.recurrence).toBe('none');
  });
});

describe('import depuis Google Sheets (ONB-09)', () => {
  it('adresse d’une feuille partagée → export CSV de l’onglet ; feuille privée refusée', async () => {
    const { googleSheetCsv } = await import('./planning.ts');
    const seen: string[] = [];
    const fetchText = async (url: string) => {
      seen.push(url);
      return { text: 'Compte;S47\nJP;Sujet', url };
    };
    expect(await googleSheetCsv('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit#gid=42', fetchText)).toContain('Sujet');
    expect(seen[0]).toBe('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/export?format=csv&gid=42');
    await expect(googleSheetCsv('https://exemple.fr/feuille.csv', fetchText)).rejects.toMatchObject({ code: 'feuille_invalide' });
    const login = async (url: string) => ({ text: '<!DOCTYPE html><html>Connexion</html>', url });
    await expect(googleSheetCsv('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit', login)).rejects.toMatchObject({ code: 'feuille_privee' });
  });
});

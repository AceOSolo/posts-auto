import { FakeModel } from '@posts-auto/ai';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getEditorialLine, saveEditorialLine } from '../editorial/editorial-line.ts';
import { ForbiddenError } from '../errors.ts';
import { discardEditorialDraft, getEditorialDraft, missingDraftFields, prepareEditorialDraft, startEmptyDraft, updateDraftField, validateEditorialDraft } from './editorial-draft.ts';
import { getOnboarding, validateAccountsMyself } from './onboarding.ts';

let db: Database;
const NOW = new Date('2026-11-20T10:00:00Z');
const answer = {
  positioning: 'Atelier Sûr forme les équipes du bâtiment.',
  offers: 'Formation SST',
  audiences: 'Dirigeants de PME',
  allowedProofs: '',
  tone: 'Vouvoiement.',
  bannedPhrases: ['leader du marché'],
  toVerify: ['Quels clients citer ?'],
  ignoredInstructions: [],
};
const REPLIES = { answers: { offer: 'Formations SST', audience: 'Dirigeants de PME', tone: 'Direct' } };

async function workspace(name: string, role: 'admin' | 'editor' = 'editor') {
  const workspaceId = (await createOrganization(db)).workspaceIds[0] as string;
  const userId = await createUser(db, name);
  await addMember(db, workspaceId, userId, role);
  return { workspaceId, userId };
}

beforeAll(async () => {
  db = await openTestDatabase();
});
afterAll(() => closeTestDatabase(db));

describe('relecture de la ligne éditoriale (A1-07, A1-09, A1-10)', () => {
  it('la proposition est gardée : la reprendre ne rappelle pas l’IA et rend les corrections', async () => {
    const { workspaceId, userId } = await workspace('reprise');
    let calls = 0;
    const model = new FakeModel(() => {
      calls += 1;
      return answer;
    });
    await prepareEditorialDraft(db, model, userId, workspaceId, REPLIES, NOW);
    await updateDraftField(db, userId, workspaceId, 'positioning', '  Ma correction  ');
    const reopened = await prepareEditorialDraft(db, model, userId, workspaceId, REPLIES, NOW);
    expect(calls).toBe(1);
    expect(reopened.positioning).toBe('Ma correction');
    expect((await getEditorialDraft(db, userId, workspaceId))?.offers).toBe('Formation SST');
    expect((await getOnboarding(db, userId, workspaceId)).hasEditorialDraft).toBe(true);
    // Rien n'est enregistré comme ligne avant la validation.
    expect((await getEditorialLine(db, userId, workspaceId)).line.version).toBe(0);
  });

  it('repartir de zéro relance l’IA', async () => {
    const { workspaceId, userId } = await workspace('zero');
    let calls = 0;
    const model = new FakeModel(() => {
      calls += 1;
      return answer;
    });
    await prepareEditorialDraft(db, model, userId, workspaceId, REPLIES, NOW);
    await prepareEditorialDraft(db, model, userId, workspaceId, REPLIES, NOW, { restart: true });
    expect(calls).toBe(2);
  });

  it('valider enregistre la ligne, ferme la relecture et coche l’étape', async () => {
    const { workspaceId, userId } = await workspace('validation');
    await prepareEditorialDraft(db, new FakeModel(() => answer), userId, workspaceId, REPLIES, NOW);
    expect(await validateEditorialDraft(db, userId, workspaceId, NOW)).toEqual({ version: 1 });
    const { line } = await getEditorialLine(db, userId, workspaceId);
    expect(line).toMatchObject({ positioning: answer.positioning, offers: answer.offers, bannedPhrases: ['leader du marché'] });
    expect(await getEditorialDraft(db, userId, workspaceId)).toBeNull();
    expect((await getOnboarding(db, userId, workspaceId)).steps.find((s) => s.key === 'ligne')?.done).toBe(true);
  });

  it('une ligne sans l’essentiel ne se valide pas', async () => {
    const { workspaceId, userId } = await workspace('incomplete');
    await startEmptyDraft(db, userId, workspaceId);
    const draft = await updateDraftField(db, userId, workspaceId, 'positioning', 'Qui nous sommes');
    expect(missingDraftFields(draft)).toEqual(['offers', 'audiences']);
    await expect(validateEditorialDraft(db, userId, workspaceId, NOW)).rejects.toMatchObject({ code: 'ligne_incomplete' });
    expect((await getEditorialLine(db, userId, workspaceId)).line.version).toBe(0);
  });

  it('une première ligne entièrement vide est refusée, une ligne partielle ne coche pas l’étape', async () => {
    const { workspaceId, userId } = await workspace('vide');
    const { line } = await getEditorialLine(db, userId, workspaceId);
    const empty = { positioning: '', offers: '', audiences: '', allowedProofs: '', tone: '', bannedPhrases: [], rules: line.rules };
    await expect(saveEditorialLine(db, userId, workspaceId, empty, NOW)).rejects.toMatchObject({ code: 'ligne_vide' });
    await saveEditorialLine(db, userId, workspaceId, { ...empty, positioning: 'Seulement qui nous sommes' }, NOW);
    const step = (await getOnboarding(db, userId, workspaceId)).steps.find((s) => s.key === 'ligne');
    expect(step).toMatchObject({ done: false });
    expect(step?.detail).toMatch(/À compléter/);
    // Compléter repart de ce qui est déjà écrit.
    await startEmptyDraft(db, userId, workspaceId);
    expect((await getEditorialDraft(db, userId, workspaceId))?.positioning).toBe('Seulement qui nous sommes');
  });

  it('abandonner une relecture ne touche pas à la ligne en vigueur', async () => {
    const { workspaceId, userId } = await workspace('abandon');
    await prepareEditorialDraft(db, new FakeModel(() => answer), userId, workspaceId, REPLIES, NOW);
    await discardEditorialDraft(db, userId, workspaceId);
    expect(await getEditorialDraft(db, userId, workspaceId)).toBeNull();
  });

  it('réservée à la gestion du contenu', async () => {
    const { workspaceId } = await workspace('droits');
    const viewer = await createUser(db, 'lecteur-brouillon');
    await addMember(db, workspaceId, viewer, 'viewer');
    await expect(getEditorialDraft(db, viewer, workspaceId)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(updateDraftField(db, viewer, workspaceId, 'tone', 'x')).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('page d’entreprise sans validateur (A1-04)', () => {
  it('« Je valide moi-même » termine l’étape en un clic, sans toucher aux comptes déjà pourvus', async () => {
    const { workspaceId, userId } = await workspace('page-seule', 'admin');
    const holder = await createUser(db, 'titulaire-page');
    await addMember(db, workspaceId, holder, 'contributor');
    const page = await createAccount(db, workspaceId, { kind: 'page', display_name: 'Ma page' });
    const profile = await createAccount(db, workspaceId, { holder_user_id: holder });
    await asSystem(db, (trx) =>
      trx
        .insertInto('account_profiles')
        .values([page, profile].map((id) => ({ account_id: id, workspace_id: workspaceId, usual_slots: JSON.stringify([{ weekday: 2, time: '09:00' }]) })))
        .execute(),
    );
    expect((await getOnboarding(db, userId, workspaceId)).accountsToFinish.map((a) => a.id)).toEqual([page]);
    expect(await validateAccountsMyself(db, userId, workspaceId, NOW)).toBe(1);
    const delegates = await asSystem(db, (trx) => trx.selectFrom('account_delegates').select(['account_id', 'user_id']).where('workspace_id', '=', workspaceId).execute());
    expect(delegates).toEqual([{ account_id: page, user_id: userId }]);
    expect((await getOnboarding(db, userId, workspaceId)).steps.find((s) => s.key === 'creneaux')?.done).toBe(true);
    expect(await validateAccountsMyself(db, userId, workspaceId, NOW)).toBe(0);
  });

  it('réservé au propriétaire et aux administrateurs', async () => {
    const { workspaceId, userId } = await workspace('editeur-page', 'editor');
    await createAccount(db, workspaceId, { kind: 'page' });
    expect((await getOnboarding(db, userId, workspaceId)).canAssignValidators).toBe(false);
    await expect(validateAccountsMyself(db, userId, workspaceId, NOW)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError, NotFoundError } from '../errors.ts';
import { quarterStart, setLeaderboardOptIn, setTeamGoal, teamActivity } from './team.ts';

const NOW = new Date('2026-12-04T09:00:00Z');
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
let db: Database;
let workspaceId: string;
let ownerId: string;
const people = { anne: '', bruno: '', chloe: '' };

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  workspaceId = org.workspaceIds[0] as string;
  ownerId = org.ownerId;
  let n = 0;
  for (const name of Object.keys(people) as (keyof typeof people)[]) {
    people[name] = await createUser(db, name);
    await addMember(db, workspaceId, people[name], 'contributor');
    await asSystem(db, (trx) => trx.updateTable('users').set({ full_name: name[0]?.toUpperCase() + name.slice(1) }).where('id', '=', people[name]).execute());
    const account = await createAccount(db, workspaceId, { holder_user_id: people[name] });
    const count = { anne: 3, bruno: 1, chloe: 0 }[name];
    for (let i = 0; i < count; i += 1) {
      n += 1;
      await createPost(db, workspaceId, account, { status: 'publie', published_at: day(-i * 7 - 1), scheduled_at: day(-i * 7 - 1), external_post_urn: `urn:li:share:${n}` });
    }
  }
  // Un post du trimestre précédent ne compte pas.
  const old = await createAccount(db, workspaceId, { kind: 'page' });
  await createPost(db, workspaceId, old, { status: 'publie', published_at: day(-80), scheduled_at: day(-80), external_post_urn: 'urn:li:share:old' });
});
afterAll(() => closeTestDatabase(db));

describe('animation des ambassadeurs (M11, D5)', () => {
  it('le trimestre commence le 1er octobre, janvier, avril ou juillet', () => {
    expect(quarterStart(NOW).toISOString().slice(0, 10)).toBe('2026-10-01');
    expect(quarterStart(new Date('2027-02-10T00:00:00Z')).toISOString().slice(0, 10)).toBe('2027-01-01');
  });

  it('chiffres d’équipe pour tous ; pas de classement sans deux volontaires', async () => {
    const activity = await teamActivity(db, people.chloe, workspaceId, NOW);
    expect(activity).toMatchObject({ quarterStart: '2026-10-01', published: 4, holders: 3, activeHolders: 2, leaderboard: [], me: { published: 0, optedIn: false, isHolder: true } });
    await setLeaderboardOptIn(db, people.anne, workspaceId, true);
    expect((await teamActivity(db, people.anne, workspaceId, NOW)).leaderboard).toEqual([]);
  });

  it('seuls les volontaires apparaissent, classés par posts publiés', async () => {
    await setLeaderboardOptIn(db, people.bruno, workspaceId, true);
    const activity = await teamActivity(db, people.bruno, workspaceId, NOW);
    expect(activity.leaderboard).toEqual([
      { name: 'Anne', published: 3, me: false },
      { name: 'Bruno', published: 1, me: true },
    ]);
    expect(activity.me).toMatchObject({ published: 1, optedIn: true });
    await setLeaderboardOptIn(db, people.bruno, workspaceId, false);
    expect((await teamActivity(db, people.anne, workspaceId, NOW)).leaderboard).toEqual([]);
  });

  it('défi du mois : objectif collectif fixé par le propriétaire, posts des profils depuis le 1er', async () => {
    const before = await teamActivity(db, people.anne, workspaceId, NOW);
    // Anne et Bruno ont publié le 3 décembre ; le post d'Anne du 26 novembre ne compte pas.
    expect(before.challenge).toEqual({ target: null, published: 2, monthStart: '2026-12-01', daysLeft: 28, suggested: 6, canEdit: false });
    await expect(setTeamGoal(db, people.anne, workspaceId, 10)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(setTeamGoal(db, ownerId, workspaceId, 0)).rejects.toMatchObject({ code: 'objectif_invalide' });
    await expect(setTeamGoal(db, ownerId, workspaceId, 2.5)).rejects.toMatchObject({ code: 'objectif_invalide' });
    await setTeamGoal(db, ownerId, workspaceId, 10);
    expect((await teamActivity(db, people.anne, workspaceId, NOW)).challenge).toMatchObject({ target: 10, published: 2 });
    expect((await teamActivity(db, ownerId, workspaceId, NOW)).challenge.canEdit).toBe(true);
    // Le mois suivant, l'objectif reste et la progression repart de zéro.
    expect((await teamActivity(db, people.anne, workspaceId, new Date('2027-01-02T08:00:00Z'))).challenge).toMatchObject({ target: 10, published: 0, monthStart: '2027-01-01' });
    await setTeamGoal(db, ownerId, workspaceId, null);
    expect((await teamActivity(db, people.anne, workspaceId, NOW)).challenge.target).toBeNull();
  });

  it('réservé aux membres', async () => {
    await expect(teamActivity(db, await createUser(db, 'x'), workspaceId, NOW)).rejects.toBeInstanceOf(NotFoundError);
    await expect(setLeaderboardOptIn(db, await createUser(db, 'y'), workspaceId, true)).rejects.toBeInstanceOf(NotFoundError);
    await expect(setTeamGoal(db, await createUser(db, 'z'), workspaceId, 5)).rejects.toBeInstanceOf(NotFoundError);
  });
});

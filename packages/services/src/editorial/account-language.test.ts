import type { Database } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError } from '../errors.ts';
import { getAccountProfile, setAccountLanguage } from './account-profiles.ts';

let db: Database;
let holder: string;
let contributor: string;
let accountId: string;
const NOW = new Date('2026-12-04T09:00:00Z');

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  const workspaceId = org.workspaceIds[0] as string;
  holder = await createUser(db, 'titulaire');
  contributor = await createUser(db, 'contributeur');
  await addMember(db, workspaceId, holder, 'contributor');
  await addMember(db, workspaceId, contributor, 'contributor');
  accountId = await createAccount(db, workspaceId, { holder_user_id: holder });
});
afterAll(() => closeTestDatabase(db));

describe('langue des posts (M18)', () => {
  it('français par défaut, réglable par le titulaire, refusé aux autres', async () => {
    expect((await getAccountProfile(db, holder, accountId)).profile.language).toBe('fr');
    await setAccountLanguage(db, holder, accountId, 'en', NOW);
    expect((await getAccountProfile(db, holder, accountId)).profile.language).toBe('en');
    await expect(setAccountLanguage(db, holder, accountId, 'de', NOW)).rejects.toMatchObject({ code: 'langue_inconnue' });
    await expect(setAccountLanguage(db, contributor, accountId, 'fr', NOW)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

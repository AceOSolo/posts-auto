import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError } from '../errors.ts';
import { cancellationReasonCounts, recordCancellationReason } from './subscriptions.ts';

let db: Database;
let owner: string;
let editor: string;
let workspaceId: string;
const NOW = new Date('2026-12-04T09:00:00Z');

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  owner = org.ownerId;
  workspaceId = org.workspaceIds[0] as string;
  editor = await createUser(db, 'editor');
  await addMember(db, workspaceId, editor, 'editor');
});
afterAll(() => closeTestDatabase(db));

describe('motif de résiliation (M13)', () => {
  it('le propriétaire donne son motif ; il est compté pour le back-office, avec sa précision', async () => {
    expect(await recordCancellationReason(db, owner, workspaceId, 'trop_cher', '  Budget serré cette année  ', NOW)).toBe('trop_cher');
    await recordCancellationReason(db, owner, workspaceId, 'trop_cher', '', new Date(NOW.getTime() + 1000));
    await recordCancellationReason(db, owner, workspaceId, 'plus_le_temps', null, new Date(NOW.getTime() + 2000));
    expect(await cancellationReasonCounts(db, new Date(NOW.getTime() - 1000))).toEqual([
      { reason: 'trop_cher', count: 2, comments: ['Budget serré cette année'] },
      { reason: 'plus_le_temps', count: 1, comments: [] },
    ]);
    const audit = await asSystem(db, (trx) => trx.selectFrom('audit_log').select('action').where('action', '=', 'abonnement.motif_resiliation').execute());
    expect(audit).toHaveLength(3);
  });

  it('refuse un motif inconnu et une personne qui n’est pas propriétaire', async () => {
    await expect(recordCancellationReason(db, owner, workspaceId, 'n_importe_quoi', null, NOW)).rejects.toMatchObject({ code: 'motif_requis' });
    await expect(recordCancellationReason(db, editor, workspaceId, 'autre', null, NOW)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NotFoundError } from '../errors.ts';
import { notificationMail } from '../mail/templates.ts';
import { publishingStreak, valueSummary, weekKey } from './value.ts';

const NOW = new Date('2026-12-04T09:00:00Z'); // un vendredi
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

describe('série de semaines publiées (M7)', () => {
  it('le lundi de la semaine', () => {
    expect(weekKey(NOW)).toBe('2026-11-30');
    expect(weekKey(new Date('2026-11-30T00:00:00Z'))).toBe('2026-11-30');
    // Lundi 0 h 30 à Paris, encore dimanche en UTC : déjà la nouvelle semaine.
    expect(weekKey(new Date('2026-11-29T23:30:00Z'))).toBe('2026-11-30');
    // Dimanche 23 h 30 à Paris : encore la semaine précédente.
    expect(weekKey(new Date('2026-11-29T22:30:00Z'))).toBe('2026-11-23');
  });

  it('compte les semaines d’affilée ; la semaine en cours sans post ne casse pas la série', () => {
    expect(publishingStreak([], NOW)).toBe(0);
    expect(publishingStreak([day(-1), day(-8), day(-15)], NOW)).toBe(3);
    expect(publishingStreak([day(-8), day(-15)], NOW)).toBe(2);
    expect(publishingStreak([day(-1), day(-15)], NOW)).toBe(1);
    expect(publishingStreak([day(-22)], NOW)).toBe(0);
  });
});

describe('bilan d’un espace (M7)', () => {
  let db: Database;
  let owner: string;
  let workspaceId: string;

  beforeAll(async () => {
    db = await openTestDatabase();
    const org = await createOrganization(db);
    owner = org.ownerId;
    workspaceId = org.workspaceIds[0] as string;
    const accountId = await createAccount(db, workspaceId);
    for (const [n, at] of [day(-2), day(-9), day(-16), day(-60)].entries()) {
      await createPost(db, workspaceId, accountId, { status: 'publie', published_at: at, scheduled_at: at, external_post_urn: `urn:li:share:${n}` });
    }
    await createPost(db, workspaceId, accountId, { status: 'a_valider', scheduled_at: day(1) });
  });
  afterAll(() => closeTestDatabase(db));

  it('série, posts publiés et temps évité (45 minutes par post par défaut)', async () => {
    expect(await valueSummary(db, owner, workspaceId, NOW)).toEqual({ streakWeeks: 3, publishedTotal: 4, publishedLast30Days: 3, hoursSaved: 3, minutesPerPost: 45 });
  });

  it('le temps par post se règle dans le back-office', async () => {
    await asSystem(db, (trx) => trx.insertInto('platform_settings').values({ key: 'minutes_per_post', value: JSON.stringify(90) }).execute());
    expect((await valueSummary(db, owner, workspaceId, NOW)).hoursSaved).toBe(6);
  });

  it('réservé aux membres de l’espace', async () => {
    await expect(valueSummary(db, await createUser(db, 'inconnu'), workspaceId, NOW)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('le récapitulatif du lundi parle de la série à partir de 2 semaines', () => {
    const ctx = { appUrl: 'https://app.exemple.fr', recipientName: 'Jean' };
    expect(notificationMail('recap_hebdo', { week: '2026-11-30', count: 2, streak: 5 }, ctx)?.text).toContain('depuis 5 semaines d’affilée');
    expect(notificationMail('recap_hebdo', { week: '2026-11-30', count: 2, streak: 1 }, ctx)?.text).not.toContain('d’affilée');
    expect(notificationMail('recap_hebdo', { week: '2026-11-30', count: 2 }, ctx)?.text).not.toContain('d’affilée');
  });
});

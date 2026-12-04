/**
 * Chaque client voit son périmètre, et demander un post est évident (W2-03, W2-04, W2-07, W2-15).
 * Une agence de test est créée pour ce fichier, puis retirée à la fin.
 */
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { DEFAULT_DATABASE_URL, asSystem, createDatabase } from '@posts-auto/db';
import { consumeLoginLink, requestLoginLink } from '@posts-auto/services';
import { expectAccessible, expectNoHorizontalScroll, sessions, signIn } from './helpers.ts';

interface Agency {
  readonly orgId: string;
  readonly userIds: readonly string[];
  readonly owner: string;
  readonly contact: string;
  readonly alpha: string;
  readonly beta: string;
}

const hours = (n: number) => new Date(Date.now() + n * 3_600_000);

async function createAgency(): Promise<Agency> {
  const db = createDatabase(process.env['DATABASE_URL'] ?? DEFAULT_DATABASE_URL, { maxConnections: 1 });
  const stamp = randomUUID().slice(0, 8);
  try {
    const ids = await asSystem(db, async (trx) => {
      const person = async (label: string) =>
        (await trx.insertInto('users').values({ email: `${label}-${stamp}@demo.example.test`, full_name: label }).returning('id').executeTakeFirstOrThrow()).id;
      const ownerId = await person('agence');
      const contactId = await person('contact');
      const org = await trx.insertInto('organizations').values({ name: `Agence ${stamp}`, kind: 'agence', trial_ends_at: hours(24 * 10) }).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('org_members').values({ org_id: org.id, user_id: ownerId, role: 'owner' }).execute();
      const space = async (name: string) => (await trx.insertInto('workspaces').values({ org_id: org.id, name: `${name} ${stamp}` }).returning('id').executeTakeFirstOrThrow()).id;
      const alpha = await space('Alpha');
      const beta = await space('Beta');
      await trx.insertInto('workspace_members').values([
        { workspace_id: alpha, user_id: ownerId, role: 'admin' },
        { workspace_id: beta, user_id: ownerId, role: 'admin' },
        { workspace_id: alpha, user_id: contactId, role: 'admin' },
      ]).execute();
      const posts: [string, number][] = [[alpha, 2], [beta, 1]];
      for (const [workspaceId, count] of posts) {
        const account = await trx
          .insertInto('social_accounts')
          .values({ workspace_id: workspaceId, kind: 'profile', external_urn: `urn:li:person:${randomUUID()}`, display_name: `Profil ${stamp}`, holder_user_id: ownerId, status: 'connected' })
          .returning('id')
          .executeTakeFirstOrThrow();
        for (let i = 0; i < count; i += 1) {
          const at = hours(48 + i * 24);
          const post = await trx.insertInto('posts').values({ workspace_id: workspaceId, account_id: account.id, week_start: '2026-11-23', scheduled_at: at, original_scheduled_at: at, status: 'a_valider', origin: 'planning' }).returning('id').executeTakeFirstOrThrow();
          const version = await trx.insertInto('post_versions').values({ post_id: post.id, workspace_id: workspaceId, revision: 1, body: `Post ${i + 1} de ${workspaceId === alpha ? 'Alpha' : 'Beta'}`, author_kind: 'ai' }).returning('id').executeTakeFirstOrThrow();
          await trx.updateTable('posts').set({ current_version_id: version.id }).where('id', '=', post.id).execute();
        }
      }
      return { orgId: org.id, ownerId, contactId, alpha, beta, ownerEmail: `agence-${stamp}@demo.example.test`, contactEmail: `contact-${stamp}@demo.example.test` };
    });
    const open = async (email: string) => {
      const link = await requestLoginLink(db, email, new Date());
      if (link.kind !== 'send') throw new Error(link.kind);
      const outcome = await consumeLoginLink(db, link.token, new Date(), { userAgent: 'playwright' });
      if (!outcome.ok) throw new Error('connexion');
      return outcome.session.sessionToken;
    };
    return { orgId: ids.orgId, userIds: [ids.ownerId, ids.contactId], owner: await open(ids.ownerEmail), contact: await open(ids.contactEmail), alpha: ids.alpha, beta: ids.beta };
  } finally {
    await db.destroy();
  }
}

let agency: Agency;
test.beforeAll(async () => {
  agency = await createAgency();
});
test.afterAll(async () => {
  const db = createDatabase(process.env['DATABASE_URL'] ?? DEFAULT_DATABASE_URL, { maxConnections: 1 });
  try {
    await asSystem(db, async (trx) => {
      await trx.deleteFrom('organizations').where('id', '=', agency.orgId).execute();
      await trx.deleteFrom('users').where('id', 'in', [...agency.userIds]).execute();
    });
  } finally {
    await db.destroy();
  }
});

test.describe('agence : chacun son périmètre', () => {
  test('W2-07 : la file Valider nomme le client et se filtre', async ({ page, context, baseURL }) => {
    await signIn(context, baseURL as string, agency.owner);
    await page.goto('/');
    const filter = page.getByLabel('Client affiché');
    await expect(filter).toBeVisible();
    await expect(page.locator('li.card', { hasText: 'Post 1 de Beta' }).getByText(/^Beta /)).toBeVisible();
    await expect(page.locator('li.card', { hasText: 'Post 1 de Alpha' }).getByText(/^Alpha /)).toBeVisible();
    await filter.selectOption(agency.beta);
    await expect(page).toHaveURL(new RegExp(`client=${agency.beta}`));
    await expect(page.getByText('Post 1 de Beta')).toBeVisible();
    await expect(page.getByText('Post 1 de Alpha')).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await expectAccessible(page);
  });

  test('W2-07 : un client à un seul espace garde un écran sans filtre', async ({ page, context, baseURL }) => {
    await signIn(context, baseURL as string, sessions().jp);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: /^À valider/ })).toBeVisible();
    await expect(page.getByLabel('Client affiché')).toHaveCount(0);
  });

  test('W2-15 : le contact d’un client ne voit ni l’abonnement de l’agence ni l’autre client', async ({ page, context, baseURL }) => {
    await signIn(context, baseURL as string, agency.contact);
    const response = await page.goto(`/abonnement/${agency.alpha}`);
    expect(response?.status()).toBe(200);
    await expect(page.getByText('L’abonnement est géré par votre agence.')).toBeVisible();
    const text = await page.locator('main').innerText();
    expect(text).not.toMatch(/Beta|Souscrire|Essentiel|€|Essai gratuit/);
    await page.goto(`/ligne/${agency.alpha}`);
    await expect(page.locator('.side-sub:visible, .mobile-tabs:visible').getByRole('link', { name: 'Ligne éditoriale' })).toBeVisible();
    await expect(page.locator('.side-sub:visible, .mobile-tabs:visible').getByRole('link', { name: 'Abonnement' })).toHaveCount(0);
    expect((await page.goto(`/abonnement/${agency.beta}`))?.status()).toBe(404);
  });
});

test.describe('demander un post', () => {
  test('W2-04 : l’action est visible dès Créer, le menu garde cinq rubriques', async ({ page, context, baseURL }) => {
    await signIn(context, baseURL as string, agency.contact);
    await page.goto(`/planning/${agency.alpha}`);
    await expect(page.locator('.side-link')).toHaveText([/Accueil/, /Créer/, /Équipe/, /Paramètres/, /Mon compte/]);
    await page.getByRole('link', { name: 'Demander un post' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Demander un post' })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.side-sub:visible, .mobile-tabs:visible').getByRole('link', { name: 'Planning' })).toHaveAttribute('aria-current', 'page');
  });

  test('W2-03 : compte unique coché, une erreur garde la saisie, puis la demande part', async ({ page, context, baseURL }) => {
    await signIn(context, baseURL as string, agency.contact);
    await page.goto(`/demandes/${agency.alpha}`);
    const account = page.getByRole('checkbox', { name: /Profil/ });
    await expect(account).toBeChecked();
    const text = `Annoncer notre webinaire ${randomUUID().slice(0, 8)}`;
    await page.getByLabel('Ce que vous voulez dire').fill(text);
    await page.getByLabel('Liens (un par ligne)').fill('https://exemple.fr/webinaire');
    // Une date passée : le serveur refuse, rien de ce qui est saisi ne doit disparaître.
    await page.getByLabel(/^Date/).fill('2020-01-15');
    await expect(page.getByRole('radio', { name: 'À une date précise' })).toBeChecked();
    await page.getByRole('button', { name: 'Envoyer la demande' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Cette date est passée' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByLabel('Ce que vous voulez dire')).toHaveValue(text);
    await expect(page.getByLabel('Liens (un par ligne)')).toHaveValue('https://exemple.fr/webinaire');
    await expect(page.getByLabel(/^Date/)).toHaveValue('2020-01-15');
    await expect(account).toBeChecked();
    await page.getByRole('radio', { name: 'Au prochain créneau libre' }).check();
    await page.getByRole('button', { name: 'Envoyer la demande' }).click();
    await expect(page.getByText('Demande envoyée')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('li.card', { hasText: text })).toBeVisible();
    await expect(page.getByLabel('Ce que vous voulez dire')).toHaveValue('');
  });
});

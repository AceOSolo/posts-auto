import { expect, test } from '@playwright/test';
import { sessions, signIn } from './helpers.ts';

/** V3-05, V3-06 : retour exact après la connexion, saisie conservée si la session expire. */
test.describe('retour après connexion', () => {
  test('page demandée sans session : la connexion y ramène', async ({ page, context, baseURL }) => {
    const { claire, workspaceId } = sessions();
    const wanted = `/planning/${workspaceId}/semaine?semaine=2026-W50`;
    await page.goto(wanted);
    await expect(page).toHaveURL(/\/connexion\?retour=/);
    await expect(page.locator('input[name="retour"]')).toHaveValue(wanted);
    await signIn(context, baseURL as string, claire);
    await page.reload();
    await expect(page).toHaveURL(new RegExp(`${wanted.replace('?', '\\?')}$`));
  });

  for (const hostile of ['//evil.example/', 'https://evil.example/', '/.//evil.example', '/\\evil.example']) {
    test(`adresse de retour externe ignorée : ${hostile}`, async ({ page, context, baseURL }) => {
      await page.goto(`/connexion?retour=${encodeURIComponent(hostile)}`);
      await expect(page.locator('input[name="retour"]')).toHaveCount(0);
      await signIn(context, baseURL as string, sessions().claire);
      await page.reload();
      expect(new URL(page.url()).origin).toBe(new URL(baseURL as string).origin);
      expect(new URL(page.url()).pathname).toBe('/');
    });
  }

  test('session expirée en plein formulaire : explication, retour au post, saisie rendue', async ({ page, context, baseURL }) => {
    const { jp } = sessions();
    await signIn(context, baseURL as string, jp);
    await page.goto('/');
    const href = await page.getByRole('link', { name: 'Voir le détail' }).first().getAttribute('href');
    const target = `${href as string}?action=modifier`;
    await page.goto(target);
    const typed = `Correction en cours ${Date.now()}`;
    await page.locator('#texte').fill(typed);
    await context.clearCookies();
    await page.getByRole('button', { name: 'Enregistrer le texte' }).click();
    await expect(page).toHaveURL(/\/connexion\?/);
    await expect(page.getByText('Votre session a expiré')).toBeVisible();

    await signIn(context, baseURL as string, jp);
    await page.reload();
    await expect(page).toHaveURL(new RegExp(`${target.replace('?', '\\?')}`));
    await expect(page.getByText('Votre saisie est revenue')).toBeVisible();
    await expect(page.locator('#texte')).toHaveValue(typed);
  });
});

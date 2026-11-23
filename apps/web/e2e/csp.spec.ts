import { type Page, expect, test } from '@playwright/test';
import { sessions, signIn } from './helpers.ts';

/** Relève toute violation de la CSP signalée par le navigateur. */
function watchViolations(page: Page): string[] {
  const violations: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) violations.push(`${page.url()} : ${message.text()}`);
  });
  return violations;
}

/** React a pris la main sur la page : ses scripts, portant le nonce, se sont exécutés. */
const expectHydrated = (page: Page) => page.waitForFunction(() => Object.keys(document).some((key) => key.startsWith('__reactContainer')), undefined, { timeout: 10_000 });

test.describe('politique de sécurité du contenu', () => {
  test('site, connexion et inscription : scripts exécutés, aucune violation', async ({ page }) => {
    const violations = watchViolations(page);
    for (const path of ['/', '/connexion', '/inscription', '/en']) {
      const response = await page.goto(path);
      expect(response?.headers()['content-security-policy']).toContain("'strict-dynamic'");
      await expectHydrated(page);
    }
    expect(violations).toEqual([]);
  });

  test('un nonce différent à chaque requête', async ({ request }) => {
    const nonce = async () => /'nonce-([^']+)'/.exec((await request.get('/connexion')).headers()['content-security-policy'] ?? '')?.[1];
    const [first, second] = [await nonce(), await nonce()];
    expect(first).toBeTruthy();
    expect(first).not.toBe(second);
  });

  test('du code injecté dans le HTML de la page ne s’exécute pas', async ({ page }) => {
    // Simule un contenu malveillant rendu par le serveur : script et attribut d'événement, sans nonce.
    await page.route('**/connexion', async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace('</body>', '<script>window.__injecte="script"</script><img src="/absente.png" alt="" onerror="window.__injecte=\'image\'"></body>');
      await route.fulfill({ response, body });
    });
    const violations = watchViolations(page);
    await page.goto('/connexion');
    await expect.poll(() => violations.length).toBeGreaterThanOrEqual(2);
    expect(await page.evaluate(() => (window as unknown as { __injecte?: string }).__injecte)).toBeUndefined();
  });

  test('formulaire de connexion : l’action serveur aboutit', async ({ page }) => {
    const violations = watchViolations(page);
    await page.goto('/connexion');
    await expectHydrated(page);
    await page.getByLabel('Adresse e-mail professionnelle').fill(`csp-${Date.now()}@exemple.test`);
    await page.getByRole('button', { name: /lien/i }).first().click();
    await page.waitForURL(/message=(envoye|trop)/);
    expect(violations).toEqual([]);
  });

  test('application : pages, navigation et médias', async ({ page, context, baseURL }) => {
    await signIn(context, baseURL as string, sessions().jp);
    const violations = watchViolations(page);
    const { workspaceId } = sessions();
    for (const path of ['/', `/planning/${workspaceId}`, `/tableau/${workspaceId}`, `/comptes/${workspaceId}`, `/visuels/${workspaceId}`, '/moi']) {
      await page.goto(path);
      await expectHydrated(page);
    }
    // Médiathèque de la démonstration : l'image s'affiche et garde sa CSP stricte.
    await page.goto(`/visuels/${workspaceId}/photos`);
    await expectHydrated(page);
    await page.waitForLoadState('networkidle');
    const image = page.locator('img[src^="/media/"]').first();
    await image.scrollIntoViewIfNeeded();
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
    const media = await page.request.get((await image.getAttribute('src')) as string);
    expect(media.status()).toBe(200);
    expect(media.headers()['content-security-policy']).toBe("default-src 'none'");
    expect(violations).toEqual([]);
  });

  test('supervision et exports gardent leurs propres en-têtes', async ({ request }) => {
    const health = await request.get('/sante');
    expect(health.status()).toBe(200);
    expect(health.headers()['content-security-policy']).toBeUndefined();
    expect(await health.json()).toEqual({ ok: true });
  });
});

import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy, isPageRoute } from './csp.ts';

const directive = (policy: string, name: string) => policy.split('; ').find((d) => d.startsWith(`${name} `));

describe('politique de sécurité du contenu', () => {
  it('production : scripts au nonce seulement, sans inline ni eval', () => {
    const script = directive(contentSecurityPolicy('abc', { development: false }), 'script-src');
    expect(script).toContain("'nonce-abc'");
    expect(script).toContain("'strict-dynamic'");
    expect(script).not.toContain('unsafe-inline');
    expect(script).not.toContain('unsafe-eval');
  });

  it('développement : eval et rechargement à chaud permis', () => {
    const policy = contentSecurityPolicy('abc', { development: true });
    expect(directive(policy, 'script-src')).toContain("'unsafe-eval'");
    expect(directive(policy, 'connect-src')).toContain('ws:');
  });

  it('interdit plugins, base détournée et mise en cadre', () => {
    const policy = contentSecurityPolicy('abc', { development: false });
    expect(directive(policy, 'object-src')).toBe("object-src 'none'");
    expect(directive(policy, 'base-uri')).toBe("base-uri 'none'");
    expect(directive(policy, 'frame-ancestors')).toBe("frame-ancestors 'none'");
  });

  it('les vidéos du site se lisent dans les pages (aperçu M4), pas celles d’ailleurs', () => {
    expect(directive(contentSecurityPolicy('abc', { development: false }), 'media-src')).toBe("media-src 'self'");
  });

  it('les formulaires peuvent rejoindre les connexions et le paiement', () => {
    const forms = directive(contentSecurityPolicy('abc', { development: false }), 'form-action');
    for (const host of ['https://www.linkedin.com', 'https://accounts.google.com', 'https://login.microsoftonline.com', 'https://www.canva.com', 'https://checkout.stripe.com', 'https://billing.stripe.com']) {
      expect(forms).toContain(host);
    }
  });

  it.each(['/media/abc', '/valider/jeton/media/abc', '/admin/galerie/apercu', '/visuels/w/modeles/t/apercu', '/tableau/w/export', '/tableau/w/rapport', '/planning/w/export', '/abonnement/w/export', '/moi/export', '/sante', '/sante/stockage', '/llms.txt', '/mcp', '/.well-known/oauth-authorization-server', '/oauth/token', '/oauth/register', '/oauth/authorize/decision', '/logo-agence/0b5e5a52-2d1c-4c4e-9d3b-0f6f1a2b3c4d'])(
    '%s garde ses propres en-têtes',
    (pathname) => expect(isPageRoute(pathname)).toBe(false),
  );

  it.each(['/', '/site', '/connexion', '/valider/jeton', '/tableau/w', '/planning/w', '/moi', '/visuels/w/modeles/t', '/santemoi', '/oauth/authorize', '/mcpx', '/logo-agence'])('%s est une page', (pathname) => expect(isPageRoute(pathname)).toBe(true));
});

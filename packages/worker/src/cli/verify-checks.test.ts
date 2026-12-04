import { describe, expect, it } from 'vitest';
import {
  type GetJson,
  checkBflCredits,
  checkBrevoSender,
  checkHiggsfieldKey,
  checkOpenAiImages,
  checkStripePortal,
  checkStripeTax,
  higgsfieldCostIssue,
  imageCostIssue,
  missingScopeCount,
  stripeKeyIssue,
} from './verify-checks.ts';

const server = (routes: Record<string, { status?: number; body?: Record<string, unknown> }>): GetJson =>
  async (url) => {
    const key = Object.keys(routes).sort((a, b) => b.length - a.length).find((k) => url.endsWith(k) || url.includes(k));
    if (key === undefined) throw new Error(`Appel inattendu : ${url}`);
    return { status: routes[key]?.status ?? 200, body: routes[key]?.body ?? {} };
  };

const brevo = (senders: unknown[], domains: unknown[] = []) =>
  server({ '/v3/account': { body: { companyName: 'SimplX' } }, '/v3/senders': { body: { senders } }, '/v3/senders/domains': { body: { domains } } });

describe('Brevo', () => {
  it('expéditeur déclaré et actif', async () => {
    await expect(checkBrevoSender(brevo([{ email: 'Contact@exemple.fr', active: true }]), 'k', 'contact@exemple.fr')).resolves.toBe('SimplX');
  });

  it('adresse non déclarée sur un domaine authentifié : acceptée', async () => {
    await expect(checkBrevoSender(brevo([], [{ domain_name: 'exemple.fr', authenticated: true, verified: true }]), 'k', 'contact@exemple.fr')).resolves.toMatch(/domaine exemple.fr authentifié/);
  });

  it('adresse inconnue sur un domaine non authentifié : refusée', async () => {
    await expect(checkBrevoSender(brevo([], [{ domain_name: 'exemple.fr', authenticated: false }]), 'k', 'contact@exemple.fr')).rejects.toThrow(/pas un expéditeur déclaré/);
  });

  it('expéditeur inactif sans domaine authentifié : refusé', async () => {
    await expect(checkBrevoSender(brevo([{ email: 'contact@exemple.fr', active: false }]), 'k', 'contact@exemple.fr')).rejects.toThrow(/pas encore validé/);
  });

  it('clé refusée', async () => {
    await expect(checkBrevoSender(server({ '/v3/account': { status: 401 } }), 'k', 'contact@exemple.fr')).rejects.toThrow(/clé refusée/);
  });
});

describe('Stripe', () => {
  it('une clé de test est une erreur, sauf en recette', () => {
    expect(stripeKeyIssue('sk_test_x', false)).toMatch(/clé de test/);
    expect(stripeKeyIssue('sk_test_x', true)).toBeNull();
    expect(stripeKeyIssue('sk_live_x', false)).toBeNull();
    expect(stripeKeyIssue('rk_live_x', false)).toBeNull();
    expect(stripeKeyIssue('autre', true)).toMatch(/inconnu/);
  });

  it('Stripe Tax doit être actif', async () => {
    await expect(checkStripeTax(server({ '/tax/settings': { body: { status: 'active' } } }), {})).resolves.toBe('actif');
    await expect(checkStripeTax(server({ '/tax/settings': { body: { status: 'pending' } } }), {})).rejects.toThrow(/pas actif/);
    await expect(checkStripeTax(server({ '/tax/settings': { status: 403 } }), {})).rejects.toThrow(/HTTP 403/);
  });

  it('le portail client doit être enregistré', async () => {
    await expect(checkStripePortal(server({ '/billing_portal/configurations': { body: { data: [{ id: 'bpc_1' }] } } }), {})).resolves.toBe('enregistré');
    await expect(checkStripePortal(server({ '/billing_portal/configurations': { body: { data: [] } } }), {})).rejects.toThrow(/aucun portail/);
  });
});

describe('Higgsfield', () => {
  it('distingue une clé refusée d’une demande inconnue', async () => {
    await expect(checkHiggsfieldKey(server({ '/requests/': { status: 404 } }), 'i', 's')).resolves.toBe('clé acceptée');
    await expect(checkHiggsfieldKey(server({ '/requests/': { status: 401 } }), 'i', 's')).rejects.toThrow(/refusée/);
    await expect(checkHiggsfieldKey(server({ '/requests/': { status: 503 } }), 'i', 's')).rejects.toThrow(/indisponible/);
  });

  it('le coût par image doit être renseigné', () => {
    expect(higgsfieldCostIssue(undefined)).toMatch(/HIGGSFIELD_COST_USD/);
    expect(higgsfieldCostIssue('0')).toMatch(/HIGGSFIELD_COST_USD/);
    expect(higgsfieldCostIssue('0.04')).toBeNull();
    expect(imageCostIssue('OPENAI_IMAGE_COST_USD', '')).toMatch(/OPENAI_IMAGE_COST_USD/);
  });
});

describe('OpenAI (images)', () => {
  const models = (data: unknown[]) => server({ '/v1/models': { body: { data } } });

  it('clé acceptée et modèle disponible, avec sa date d’arrêt si elle est annoncée', async () => {
    await expect(checkOpenAiImages(models([{ id: 'gpt-image-2.6-flare' }]), 'sk', 'gpt-image-2.6-flare')).resolves.toBe('clé acceptée, gpt-image-2.6-flare');
    await expect(checkOpenAiImages(models([{ id: 'gpt-image-2', shutdown_date: '2027-02-10' }]), 'sk', 'gpt-image-2')).resolves.toMatch(/arrêt annoncé le 2027-02-10/);
  });

  it('clé refusée, modèle absent', async () => {
    await expect(checkOpenAiImages(server({ '/v1/models': { status: 401 } }), 'sk', 'm')).rejects.toThrow(/refusée/);
    await expect(checkOpenAiImages(models([{ id: 'gpt-4o' }]), 'sk', 'gpt-image-2.6-flare')).rejects.toThrow(/absent du compte/);
  });
});

describe('Black Forest Labs', () => {
  it('lit le solde ; vide ou clé refusée : à corriger', async () => {
    await expect(checkBflCredits(server({ '/v1/credits': { body: { credits: 1250 } } }), 'k', 'https://api.eu.bfl.ai/')).resolves.toBe('solde : 1250 crédits, soit 12.50 $');
    await expect(checkBflCredits(server({ '/v1/credits': { body: { credits: 0 } } }), 'k', 'https://api.eu.bfl.ai')).rejects.toThrow(/solde vide/);
    await expect(checkBflCredits(server({ '/v1/credits': { status: 403 } }), 'k', 'https://api.eu.bfl.ai')).rejects.toThrow(/refusée/);
  });
});

describe('permissions LinkedIn', () => {
  it('compte les connexions à reconnecter, sans compter une liste que LinkedIn n’a pas renvoyée', () => {
    const expected = ['openid', 'w_member_social', 'w_organization_social'];
    expect(missingScopeCount([{ scopes: expected }, { scopes: ['openid', 'w_member_social'] }, { scopes: [] }], expected)).toBe(1);
  });
});

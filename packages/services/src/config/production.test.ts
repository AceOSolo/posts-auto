import { describe, expect, it } from 'vitest';
import { assertProductionConfig, checkProductionConfig, isPublicDeployment } from './production.ts';

const complete = {
  NODE_ENV: 'production',
  APP_URL: 'https://app.exemple.fr',
  LINKEDIN_MODE: 'api',
  LINKEDIN_CLIENT_ID: 'id',
  LINKEDIN_CLIENT_SECRET: 'secret',
  TOKEN_ENCRYPTION_KEYS: 'k1:Y2xlLWRlLXRlc3Q=',
  TOKEN_ENCRYPTION_KEY_ID: 'k1',
  AI_MODE: 'anthropic',
  ANTHROPIC_API_KEY: 'cle',
  BREVO_API_KEY: 'cle',
  MAIL_FROM: 'contact@exemple.fr',
  BILLING_MODE: 'stripe',
  STRIPE_SECRET_KEY: 'sk_live_cle',
  STRIPE_WEBHOOK_SECRET: 'whsec_cle',
  SUPPORT_EMAIL: 'support@exemple.fr',
};

describe('garde de mise en production', () => {
  it('une configuration complète démarre sans alerte', () => {
    expect(checkProductionConfig(complete)).toEqual({ errors: [], warnings: [] });
    expect(() => assertProductionConfig(complete)).not.toThrow();
  });

  it('un NODE_ENV oublié sur une adresse publique ne désactive pas la garde', () => {
    const { NODE_ENV: _omitted, ...withoutNodeEnv } = complete;
    expect(isPublicDeployment(withoutNodeEnv)).toBe(true);
    expect(checkProductionConfig({ ...withoutNodeEnv, AI_MODE: 'fake' }).errors.join(' ')).toContain('AI_MODE=fake');
  });

  it('jamais de texte simulé sur un vrai LinkedIn, même en local', () => {
    const local = { NODE_ENV: 'production', APP_URL: 'http://localhost:3000', AI_MODE: 'fake', LINKEDIN_MODE: 'api', LINKEDIN_CLIENT_ID: 'id' };
    expect(checkProductionConfig(local).errors.join(' ')).toContain('texte de démonstration');
    expect(() => assertProductionConfig(local)).toThrow('Démarrage refusé');
    expect(checkProductionConfig({ ...local, LINKEDIN_MODE: 'fake' }).errors).toEqual([]);
    expect(checkProductionConfig({ NODE_ENV: 'development', AI_MODE: 'fake' }).errors).toEqual([]);
  });

  it.each([
    [{ NODE_ENV: 'development', APP_URL: 'https://app.exemple.fr', BILLING_MODE: 'fake' }],
    [{ NODE_ENV: 'production', APP_URL: 'http://localhost:3000', BILLING_MODE: 'fake' }],
    [{ NODE_ENV: 'production', APP_URL: 'http://127.0.0.1:3100', AI_MODE: 'fake' }],
  ])('développement et build local ne sont pas concernés : %j', (env) => {
    expect(isPublicDeployment(env)).toBe(false);
    expect(checkProductionConfig(env).errors).toEqual([]);
  });

  it.each(['LINKEDIN_MODE', 'AI_MODE', 'IMAGE_MODE', 'BILLING_MODE', 'SSO_MODE', 'CANVA_MODE'])('%s=fake est refusé sur un serveur public', (key) => {
    const { errors } = checkProductionConfig({ ...complete, [key]: 'fake' });
    expect(errors.some((error) => error.startsWith(`${key}=fake`))).toBe(true);
    expect(() => assertProductionConfig({ ...complete, [key]: 'fake' })).toThrow('Démarrage refusé');
  });

  it.each(['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET', 'TOKEN_ENCRYPTION_KEY_ID', 'ANTHROPIC_API_KEY', 'BREVO_API_KEY', 'MAIL_FROM'])('%s absente est refusée', (key) => {
    expect(checkProductionConfig({ ...complete, [key]: '' }).errors.some((error) => error.startsWith(key))).toBe(true);
  });

  it('adresse absente, invalide ou sans https refusée', () => {
    expect(checkProductionConfig({ ...complete, APP_URL: undefined }).errors[0]).toContain('APP_URL manquante');
    expect(checkProductionConfig({ ...complete, APP_URL: 'pas une adresse' }).errors[0]).toContain('APP_URL invalide');
    expect(checkProductionConfig({ ...complete, APP_URL: 'http://app.exemple.fr' }).errors[0]).toContain('https://');
  });

  it('clé de chiffrement du modèle de configuration, laissée vide : refusée', () => {
    expect(checkProductionConfig({ ...complete, TOKEN_ENCRYPTION_KEYS: 'k1:' }).errors[0]).toContain('TOKEN_ENCRYPTION_KEYS');
  });

  it('IA sans mode explicite refusée, images Higgsfield sans clé refusées', () => {
    expect(checkProductionConfig({ ...complete, AI_MODE: '' }).errors[0]).toContain('AI_MODE');
    expect(checkProductionConfig({ ...complete, IMAGE_MODE: 'higgsfield' }).errors).toHaveLength(2);
  });

  it('images Higgsfield sans coût renseigné : alerte, le suivi des marges serait faux', () => {
    const keys = { IMAGE_MODE: 'higgsfield,bfl', HIGGSFIELD_API_KEY_ID: 'id', HIGGSFIELD_API_KEY_SECRET: 'secret', BFL_API_KEY: 'k' };
    expect(checkProductionConfig({ ...complete, ...keys }).warnings[0]).toContain('HIGGSFIELD_COST_USD');
    expect(checkProductionConfig({ ...complete, ...keys, HIGGSFIELD_COST_USD: '0.006' }).warnings).toEqual([]);
  });

  it('chaîne d’images : un fournisseur sans clé est laissé de côté, un seul fournisseur n’a pas de secours', () => {
    const higgsfield = { HIGGSFIELD_API_KEY_ID: 'id', HIGGSFIELD_API_KEY_SECRET: 'secret', HIGGSFIELD_COST_USD: '0.006' };
    const partial = checkProductionConfig({ ...complete, ...higgsfield, IMAGE_MODE: 'higgsfield,openai' });
    expect(partial.errors).toEqual([]);
    expect(partial.warnings).toEqual(['OpenAI listé dans IMAGE_MODE sans OPENAI_API_KEY : laissé de côté', 'Un seul fournisseur d’images (Higgsfield) : pas de secours s’il tombe ou si son solde est vide']);
    expect(checkProductionConfig({ ...complete, IMAGE_MODE: 'openai,bfl' }).errors).toEqual(['OPENAI_API_KEY manquante : aucune image ne peut être générée', 'BFL_API_KEY manquante : aucune image ne peut être générée']);
    expect(checkProductionConfig({ ...complete, ...higgsfield, IMAGE_MODE: 'higgsfield,fake' }).errors[0]).toContain('IMAGE_MODE=fake');
    const full = checkProductionConfig({ ...complete, ...higgsfield, IMAGE_MODE: 'higgsfield,openai,bfl', OPENAI_API_KEY: 'sk', BFL_API_KEY: 'k' });
    expect(full.warnings).toEqual(['OPENAI_IMAGE_COST_USD absent : le coût des images OpenAI serait compté à zéro dans le suivi des marges']);
  });

  it('sans Stripe, le pilote démarre avec une alerte ; une clé sans webhook est refusée', () => {
    const pilot = checkProductionConfig({ ...complete, STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '' });
    expect(pilot.errors).toEqual([]);
    expect(pilot.warnings[0]).toContain('Stripe non configuré');
    expect(checkProductionConfig({ ...complete, STRIPE_WEBHOOK_SECRET: '' }).errors[0]).toContain('STRIPE_WEBHOOK_SECRET');
  });

  it('clé Stripe de test et support absent : alertes transmises', () => {
    const warnings: string[] = [];
    assertProductionConfig({ ...complete, STRIPE_SECRET_KEY: 'sk_test_cle', SUPPORT_EMAIL: '' }, (message) => warnings.push(message));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('Clé Stripe de test');
  });
});

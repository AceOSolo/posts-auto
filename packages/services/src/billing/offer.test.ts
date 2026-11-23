import { type Database, asSystem } from '@posts-auto/db';
import { closeTestDatabase, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { confirmSignup, requestSignup } from '../onboarding/signup.ts';
import { LEGAL_FIELDS, loadLegalIdentity, saveLegalIdentity } from '../site/legal.ts';
import type { DemoNotifier } from '../site/site.ts';
import { offerSettings, parsePriceCents, requestOfferContact, saleReadiness, updatePackOffer, updatePlanOffer } from './offer.ts';

let db: Database;
let admin: string;
const NOW = new Date('2026-11-20T10:00:00Z');
const notifier: DemoNotifier = { notify: async () => undefined };

/** Valeurs de test, reconnaissables : elles ne servent qu'à remplir le formulaire. */
const FILLED: Record<string, string> = Object.fromEntries(LEGAL_FIELDS.map((f) => [f.key, `Valeur de test ${f.key}`]));
Object.assign(FILLED, { siren: '000 000 000', tva: 'FR00000000000', email_contact: 'contact@exemple.test', email_rgpd: 'rgpd@exemple.test' });

beforeAll(async () => {
  db = await openTestDatabase();
  admin = await createUser(db, 'editeur-offre');
  await asSystem(db, async (trx) => {
    await trx.insertInto('platform_admins').values({ user_id: admin }).execute();
    await trx.insertInto('user_totp').values({ user_id: admin, secret_encrypted: Buffer.from('x'), confirmed_at: NOW }).execute();
  });
});
afterAll(() => closeTestDatabase(db));

describe('réglage de l’offre depuis le back-office', () => {
  it('lit un montant en euros, refuse le reste', () => {
    expect(parsePriceCents('49')).toBe(4900);
    expect(parsePriceCents('49,90')).toBe(4990);
    expect(parsePriceCents(' 1 200 € ')).toBe(120000);
    expect(parsePriceCents('')).toBeNull();
    for (const wrong of ['abc', '-3', '0', '12,345']) expect(() => parsePriceCents(wrong)).toThrowError();
  });

  it('réservé aux personnes du back-office', async () => {
    const stranger = await createUser(db, 'pas-admin');
    await expect(updatePlanOffer(db, stranger, 'essentiel', { priceMonthly: '10', priceYearly: '', stripeMonthly: '', stripeYearly: '' }, NOW)).rejects.toThrow();
    await expect(offerSettings(db, stranger)).rejects.toThrow();
  });

  it('aucun prix n’est posé par défaut : tout est à renseigner', async () => {
    const readiness = await saleReadiness(db);
    expect(readiness).toMatchObject({ ready: false, sellablePlans: [], legalReviewPending: true });
    expect(readiness.missing).toContain('Formule Essentiel : prix mensuel');
    expect(readiness.missing).toContain('Identité de l’éditeur : SIREN');
    expect(readiness.missing).toHaveLength(3 + 2 + LEGAL_FIELDS.length);
  });

  it('un identifiant Stripe exige un prix affiché, et n’est utilisé qu’une fois', async () => {
    await expect(updatePlanOffer(db, admin, 'essentiel', { priceMonthly: '', priceYearly: '', stripeMonthly: 'price_a', stripeYearly: '' }, NOW)).rejects.toMatchObject({ code: 'prix_manquant' });
    await expect(updatePlanOffer(db, admin, 'essentiel', { priceMonthly: '10', priceYearly: '', stripeMonthly: 'prod_a', stripeYearly: '' }, NOW)).rejects.toMatchObject({ code: 'identifiant_stripe_invalide' });
    await expect(updatePlanOffer(db, admin, 'essentiel', { priceMonthly: '10', priceYearly: '100', stripeMonthly: 'price_a', stripeYearly: 'price_a' }, NOW)).rejects.toMatchObject({ code: 'identifiant_stripe_double' });
    await updatePlanOffer(db, admin, 'essentiel', { priceMonthly: '10', priceYearly: '100', stripeMonthly: 'price_a', stripeYearly: 'price_b' }, NOW);
    await expect(updatePlanOffer(db, admin, 'pro', { priceMonthly: '20', priceYearly: '', stripeMonthly: 'price_a', stripeYearly: '' }, NOW)).rejects.toMatchObject({ code: 'identifiant_stripe_double' });
    await expect(updatePackOffer(db, admin, 'pack-posts', { price: '5', stripePrice: 'price_b' })).rejects.toMatchObject({ code: 'identifiant_stripe_double' });
    await updatePackOffer(db, admin, 'pack-posts', { price: '5', stripePrice: 'price_pack' });
    const settings = await offerSettings(db, admin);
    expect(settings.plans.find((p) => p.key === 'essentiel')).toMatchObject({ priceMonthlyCents: 1000, priceYearlyCents: 10000, stripeMonthly: 'price_a', stripeYearly: 'price_b' });
    expect(settings.packs.find((p) => p.key === 'pack-posts')).toMatchObject({ priceCents: 500, stripePrice: 'price_pack' });
  });

  it('l’identité se renseigne une fois ; la vente s’ouvre quand tout y est, le projet tombe après relecture', async () => {
    expect(await saleReadiness(db)).toMatchObject({ ready: false, sellablePlans: ['Essentiel'] });
    await expect(saveLegalIdentity(db, admin, { ...FILLED, siren: '123' }, NOW)).rejects.toMatchObject({ code: 'identite_invalide' });
    await expect(saveLegalIdentity(db, admin, { ...FILLED, email_contact: 'pas-une-adresse' }, NOW)).rejects.toMatchObject({ code: 'identite_invalide' });

    const partial = await saveLegalIdentity(db, admin, { ...FILLED, tribunal: '' }, NOW);
    expect(partial).toMatchObject({ complete: false, final: false, missing: ['Tribunal compétent'] });

    await saveLegalIdentity(db, admin, FILLED, NOW);
    const identity = await loadLegalIdentity(db);
    expect(identity).toMatchObject({ complete: true, final: false, reviewedOn: null });
    expect(identity.values.siren).toBe('000000000');
    expect(await saleReadiness(db)).toMatchObject({ ready: true, legalReviewPending: true });

    await saveLegalIdentity(db, admin, { ...FILLED, relecture_juridique: '2026-12-01' }, NOW);
    expect(await loadLegalIdentity(db)).toMatchObject({ final: true, reviewedOn: '2026-12-01' });
    expect(await saleReadiness(db)).toMatchObject({ ready: true, legalReviewPending: false });
  });

  it('fin d’essai sans offre : la demande de contact arrive au back-office, une fois par jour', async () => {
    const request = await requestSignup(db, { email: 'contact-offre@exemple.fr', fullName: 'Marie Client', orgName: 'Client Contact', orgKind: 'entreprise', termsAccepted: true }, NOW);
    if (request.kind !== 'confirm') throw new Error(request.kind);
    const outcome = await confirmSignup(db, request.token, NOW);
    if (!outcome.ok) throw new Error('inscription');
    await requestOfferContact(db, notifier, outcome.session.userId, outcome.workspaceId, NOW);
    await requestOfferContact(db, notifier, outcome.session.userId, outcome.workspaceId, new Date(NOW.getTime() + 3_600_000));
    const rows = await asSystem(db, (trx) => trx.selectFrom('demo_requests').select(['company', 'full_name']).where('email', '=', 'contact-offre@exemple.fr').execute());
    expect(rows).toEqual([{ company: 'Client Contact', full_name: 'Marie Client' }]);
    const outsider = await createUser(db, 'hors-espace');
    await expect(requestOfferContact(db, notifier, outsider, outcome.workspaceId, NOW)).rejects.toThrow();
  });
});

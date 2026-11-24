import { PAUSED_BY_AGENCY } from '@posts-auto/services';
import { describe, expect, it } from 'vitest';
import { agencyContactCode, isBillingCode, messageFor } from './messages.ts';

describe('messages lus par le contact d’un client d’agence (X1-02)', () => {
  const billing = ['redaction_quota', 'ia_non_incluse', 'formule_insuffisante', 'essai_comptes', 'essai_termine', 'abonnement_termine', 'trop_d_espaces', 'limite_espaces', 'abonnement_actif', 'deja_abonne', 'abonnement-paye', 'paiement-en-cours', 'pack-paye', 'compte-en-pause', 'publication-manuelle', 'quota_redaction_atteint'];

  it.each(billing)('%s ne parle ni de formule, ni d’abonnement, ni de facture', (code) => {
    expect(isBillingCode(code)).toBe(true);
    const shown = agencyContactCode(code);
    if (shown !== null) expect(messageFor(shown)?.text).not.toMatch(/formule|abonnement|essai|quota|factur|paiement|pack/i);
  });

  it('les messages sans rapport avec l’offre restent tels quels', () => {
    for (const code of ['valide', 'reessai', 'interdit', 'redaction_en_pause', 'fonction_par_agence', 'limite-comptes-agence', 'accord_agence_requis']) {
      expect(isBillingCode(code)).toBe(false);
      expect(agencyContactCode(code)).toBe(code);
    }
  });

  it('un code inconnu, ou hérité d’Object, n’affiche rien', () => {
    expect(messageFor('constructor')).toBeNull();
    expect(isBillingCode('constructor')).toBe(false);
  });
});

describe('messages après une action', () => {
  it('limite atteinte chez un client d’agence : le message neutre, sans formule ni abonnement', () => {
    expect(messageFor('redaction_en_pause')).toEqual({ tone: 'error', text: PAUSED_BY_AGENCY });
    expect(messageFor('redaction_en_pause')?.text).not.toMatch(/formule|abonnement/i);
  });
});

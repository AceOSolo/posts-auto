import { describe, expect, it } from 'vitest';
import { buildSections, locate } from './app-nav-model.ts';

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const context = { workspaceId: WORKSPACE, role: 'admin' as const, owned: [], platformAdmin: false };
const tabs = (sections: ReturnType<typeof buildSections>, id: string) => sections.find((s) => s.id === id)?.tabs.map((t) => t.label);

describe('menu en cinq rubriques', () => {
  it('garde cinq rubriques', () => {
    expect(buildSections(context).map((s) => s.label)).toEqual(['Accueil', 'Créer', 'Équipe', 'Paramètres', 'Mon compte']);
  });

  it('W2-15 : le contact d’un client d’agence n’a pas l’onglet Abonnement', () => {
    expect(tabs(buildSections(context), 'parametres')).toContain('Abonnement');
    expect(tabs(buildSections({ ...context, billingHidden: true }), 'parametres')).not.toContain('Abonnement');
  });

  it('W2-04 : la page de demande est rangée sous Créer, onglet Planning', () => {
    const { section, tab } = locate(buildSections(context), `/demandes/${WORKSPACE}`);
    expect(section?.id).toBe('creer');
    expect(tab?.label).toBe('Planning');
  });
});

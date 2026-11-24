import { describe, expect, it } from 'vitest';
import { DEFAULT_WORKSPACE_CALENDAR } from '../calendar/workspace-calendar.ts';
import { DEFAULT_SLOT_RULES, type OccupiedSlot, type SlotContext } from '../scheduling/slots.ts';
import { type SendCandidate, decideSend } from './send-rule.ts';
import { TRANSITIONS } from './status.ts';

const utc = (iso: string) => new Date(iso);
const ctx = (occupied: readonly OccupiedSlot[] = []): SlotContext => ({ calendar: DEFAULT_WORKSPACE_CALENDAR, rules: DEFAULT_SLOT_RULES, occupied });

// Mardi 17 novembre 2026, 12 h à Paris.
const SLOT = utc('2026-11-17T11:00:00Z');
const candidate = (values: Partial<SendCandidate> = {}): SendCandidate => ({
  postId: 'p',
  accountId: 'a',
  scheduledAt: SLOT,
  mustPublishBy: null,
  hasBlockingMarkers: false,
  validationStale: false,
  visualNeedsReview: false,
  visualRequestOpen: false,
  block: null,
  holdsSlot: true,
  isRetry: false,
  ...values,
});

describe('la règle unique de départ', () => {
  it('recense toutes les entrées en envoi : une nouvelle voie doit passer par decideSend', () => {
    const entries = (Object.entries(TRANSITIONS) as [string, { readonly to: string }][]).filter(([, rule]) => rule.to === 'en_publication').map(([type]) => type);
    expect(entries.sort()).toEqual(['autoRetry', 'retry', 'startPublishing']);
  });

  it('à son créneau : il part', () => {
    expect(decideSend(candidate(), SLOT, ctx())).toEqual({ kind: 'send', at: SLOT });
  });

  it('un marqueur l’emporte sur tout : il repasse en validation', () => {
    expect(decideSend(candidate({ hasBlockingMarkers: true, validationStale: true, block: 'compte_en_pause' }), SLOT, ctx())).toEqual({ kind: 'revalidate', cause: 'marqueur' });
  });

  it('une validation antérieure à une déconnexion ne vaut plus (W1-02)', () => {
    expect(decideSend(candidate({ validationStale: true, isRetry: true, holdsSlot: false }), SLOT, ctx())).toEqual({ kind: 'revalidate', cause: 'deconnexion' });
  });

  it('une image restée sur l’ancien texte renvoie en validation, même à une relance (X2-01)', () => {
    expect(decideSend(candidate({ visualNeedsReview: true }), SLOT, ctx())).toEqual({ kind: 'revalidate', cause: 'visuel' });
    expect(decideSend(candidate({ visualNeedsReview: true, isRetry: true, holdsSlot: false, block: 'compte_en_pause' }), SLOT, ctx())).toEqual({ kind: 'revalidate', cause: 'visuel' });
  });

  it('une image écartée par une demande de visuel ne part par aucune voie (Y1-01)', () => {
    const open = { visualRequestOpen: true };
    const expected = { kind: 'revalidate', cause: 'visuel_demande' };
    expect(decideSend(candidate(open), SLOT, ctx())).toEqual(expected);
    expect(decideSend(candidate({ ...open, isRetry: true, holdsSlot: false }), SLOT, ctx())).toEqual(expected);
    expect(decideSend(candidate({ ...open, block: 'compte_en_pause' }), SLOT, ctx())).toEqual(expected);
    expect(decideSend(candidate({ ...open, mustPublishBy: utc('2026-11-17T10:00:00Z') }), SLOT, ctx())).toEqual(expected);
    expect(decideSend(candidate({ ...open, scheduledAt: utc('2026-11-20T11:00:00Z') }), SLOT, ctx())).toEqual(expected);
  });

  it('un blocage retient le post', () => {
    expect(decideSend(candidate({ block: 'paiement' }), SLOT, ctx())).toEqual({ kind: 'blocked', block: 'paiement' });
  });

  it('jamais après l’événement', () => {
    expect(decideSend(candidate({ mustPublishBy: utc('2026-11-17T10:00:00Z') }), SLOT, ctx())).toEqual({ kind: 'stop', reason: 'evenement_passe' });
  });

  describe('créneau à venir (W1-01)', () => {
    const lundiSoir = utc('2026-11-16T21:42:00Z'); // 22 h 42 à Paris

    it('une relance attend le créneau annoncé, à chaque clic', () => {
      const post = candidate({ holdsSlot: false, isRetry: true });
      expect(decideSend(post, lundiSoir, ctx())).toEqual({ kind: 'wait', at: SLOT, cause: 'creneau_a_venir' });
      expect(decideSend(post, new Date(lundiSoir.getTime() + 1000), ctx())).toEqual({ kind: 'wait', at: SLOT, cause: 'creneau_a_venir' });
    });

    it('même pendant les plages autorisées : personne ne devance son créneau', () => {
      expect(decideSend(candidate({ holdsSlot: false, isRetry: true }), utc('2026-11-17T09:00:00Z'), ctx())).toMatchObject({ kind: 'wait', at: SLOT });
    });

    it('son créneau à venir a été repris : il prend le prochain libre', () => {
      const decision = decideSend(candidate({ holdsSlot: false, isRetry: true }), lundiSoir, ctx([{ postId: 'autre', accountId: 'a', at: SLOT }]));
      expect(decision).toMatchObject({ kind: 'wait', cause: 'creneau_repris' });
      expect(decision.kind === 'wait' && decision.at.getTime()).not.toBe(SLOT.getTime());
    });

    it('sans créneau avant l’événement, il s’arrête', () => {
      const post = candidate({ holdsSlot: false, isRetry: true, mustPublishBy: utc('2026-11-16T22:30:00Z') });
      expect(decideSend(post, lundiSoir, ctx([{ postId: 'autre', accountId: 'a', at: SLOT }]))).toEqual({ kind: 'stop', reason: 'evenement_passe' });
    });
  });

  describe('plages autorisées', () => {
    const SOIR = utc('2026-11-17T17:00:00Z'); // 18 h 00 à Paris, dernière minute permise

    it('premier départ : la tolérance d’horloge reste, il part à 18 h 00 min 30 s', () => {
      expect(decideSend(candidate({ scheduledAt: SOIR }), new Date(SOIR.getTime() + 30_000), ctx())).toEqual({ kind: 'send', at: SOIR });
    });

    it('une relance hors plage ne part pas, même juste après son créneau', () => {
      const decision = decideSend(candidate({ scheduledAt: SOIR, isRetry: true }), new Date(SOIR.getTime() + 5 * 60_000), ctx());
      expect(decision).toMatchObject({ kind: 'wait', cause: 'hors_plage' });
      expect(decision.kind === 'wait' && decision.at.getTime()).toBeGreaterThan(SOIR.getTime());
    });

    it('un créneau choisi à la main hors des plages reste tenu, relance comprise', () => {
      const manual = utc('2026-11-17T19:00:00Z'); // 20 h à Paris
      expect(decideSend(candidate({ scheduledAt: manual, isRetry: true }), new Date(manual.getTime() + 5 * 60_000), ctx())).toEqual({ kind: 'send', at: manual });
    });

    it('très en retard la nuit : prochain créneau permis', () => {
      expect(decideSend(candidate(), utc('2026-11-17T22:00:00Z'), ctx())).toMatchObject({ kind: 'wait', cause: 'hors_plage' });
    });

    it('très en retard dans la journée : il part aussitôt', () => {
      const now = utc('2026-11-17T14:00:00Z');
      expect(decideSend(candidate(), now, ctx())).toEqual({ kind: 'send', at: now });
    });
  });

  it('en erreur, son créneau passé a été repris : il part maintenant si c’est permis', () => {
    const now = utc('2026-11-17T11:40:00Z');
    const decision = decideSend(candidate({ holdsSlot: false, isRetry: true }), now, ctx([{ postId: 'autre', accountId: 'a', at: SLOT }]));
    expect(decision).toEqual({ kind: 'send', at: now });
  });

  it('en erreur, trop près du post qui a repris son créneau : il attend l’écart minimal', () => {
    const decision = decideSend(candidate({ holdsSlot: false, isRetry: true }), utc('2026-11-17T11:05:00Z'), ctx([{ postId: 'autre', accountId: 'a', at: SLOT }]));
    expect(decision).toEqual({ kind: 'wait', at: utc('2026-11-17T11:30:00Z'), cause: 'creneau_repris' });
  });

  it('plus aucun créneau libre : il s’arrête', () => {
    const occupied: OccupiedSlot[] = [];
    for (let day = 0; day < 30; day += 1) {
      for (let slot = 0; slot < 2; slot += 1) occupied.push({ postId: `o${day}-${slot}`, accountId: 'a', at: new Date(utc('2026-11-17T22:00:00Z').getTime() + day * 86_400_000 + slot * 1000) });
    }
    expect(decideSend(candidate(), utc('2026-11-17T22:00:00Z'), ctx(occupied))).toEqual({ kind: 'stop', reason: 'plus_de_creneau' });
  });
});

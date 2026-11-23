import { describe, expect, it } from 'vitest';
import { BLOCKING_MARKER_SAMPLES } from '../testing.ts';
import { fillMarkers, findBlockingMarkers, hasBlockingMarkers, markerQuestions } from './markers.ts';

describe('marqueurs bloquants (VAL-03)', () => {
  it.each(BLOCKING_MARKER_SAMPLES)('%j → %s', (text, blocking) => {
    expect(hasBlockingMarkers(text)).toBe(blocking);
  });

  it('localise chaque marqueur pour le surligner', () => {
    const text = 'Le [À COMPLÉTER : date] à [À VÉRIFIER] heures.';
    expect(findBlockingMarkers(text)).toEqual([
      { start: 3, end: 23, text: '[À COMPLÉTER : date]' },
      { start: 26, end: 38, text: '[À VÉRIFIER]' },
    ]);
  });

  it('s’arrête en fin de ligne si le crochet n’est jamais fermé', () => {
    expect(findBlockingMarkers('[À COMPLÉTER : date\nsuite')).toEqual([
      { start: 0, end: 19, text: '[À COMPLÉTER : date' },
    ]);
  });

  it('pose une question par passage à compléter', () => {
    expect(markerQuestions('Le [À COMPLÉTER : date] à [a completer: lieu].').map((q) => q.label)).toEqual(['date', 'lieu']);
  });

  it('ne pose aucune question si un passage demande une relecture', () => {
    expect(markerQuestions('Le [À COMPLÉTER : date], [À VÉRIFIER] 30 %.')).toEqual([]);
    expect(markerQuestions('Le [à compléter].')).toEqual([]);
    expect(markerQuestions('Rien à compléter.')).toEqual([]);
  });

  it('remplace chaque passage par sa réponse, et garde ceux restés sans réponse', () => {
    const text = 'Le [À COMPLÉTER : date] à [À COMPLÉTER : lieu].';
    expect(fillMarkers(text, ['11 décembre', ' Lyon '])).toBe('Le 11 décembre à Lyon.');
    expect(fillMarkers(text, ['11 décembre', ''])).toBe('Le 11 décembre à [À COMPLÉTER : lieu].');
    expect(fillMarkers(text, [])).toBe(text);
  });

  describe('caractères invisibles (W1-03)', () => {
    const hidden = 'Webinaire le [À​ COMPLÉTER : date] pour vos équipes.';

    it('surligne le marqueur avec ses positions d’origine', () => {
      const [marker] = findBlockingMarkers(hidden);
      expect(marker?.text).toBe('[À​ COMPLÉTER : date]');
      expect(hidden.slice(marker?.start, marker?.end)).toBe(marker?.text);
    });

    it('ne prend pas dans le marqueur un caractère invisible qui le suit', () => {
      const text = 'Le [À VÉRIFIER]​ suite';
      expect(findBlockingMarkers(text)[0]?.text).toBe('[À VÉRIFIER]');
    });

    it('pose la question et remplace le passage entier', () => {
      expect(markerQuestions(hidden).map((q) => q.label)).toEqual(['date']);
      expect(fillMarkers(hidden, ['12 mars'])).toBe('Webinaire le 12 mars pour vos équipes.');
    });

    it('garde les bonnes positions avec un caractère hors du plan de base avant le marqueur', () => {
      const text = '😀​ Le [À\u{E0020} VÉRIFIER] fin';
      const [marker] = findBlockingMarkers(text);
      expect(marker?.text).toBe('[À\u{E0020} VÉRIFIER]');
    });

    it('marqueur en pleine largeur : surligné dans le texte d’origine', () => {
      const text = 'Le ［À COMPLÉTER : date］ ici';
      const [marker] = findBlockingMarkers(text);
      expect(marker?.text).toBe('［À COMPLÉTER : date］');
    });
  });

  describe('forme décomposée (V1-05)', () => {
    const nfd = 'Bonjour [À COMPLÉTER : date] à tous.';

    it('détecte le marqueur et rend ses positions dans le texte d’origine', () => {
      expect(hasBlockingMarkers(nfd)).toBe(true);
      const [marker] = findBlockingMarkers(nfd);
      expect(marker?.text).toBe('[À COMPLÉTER : date]');
      expect(nfd.slice(marker?.start, marker?.end)).toBe(marker?.text);
    });

    it('garde les bonnes positions après d’autres lettres décomposées', () => {
      const text = 'Café crème [à vérifier] fin';
      const [marker] = findBlockingMarkers(text);
      expect(text.slice(marker?.start, marker?.end)).toBe('[à vérifier]');
    });

    it('pose la question et remplace le marqueur sans toucher au reste du texte', () => {
      const text = 'Café le [À COMPLÉTER : date].';
      expect(markerQuestions(text).map((q) => q.label)).toEqual(['date']);
      expect(fillMarkers(text, ['12 mars'])).toBe('Café le 12 mars.');
    });
  });
});

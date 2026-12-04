import { describe, expect, it } from 'vitest';
import { checkPost, foldPost } from './post-check.ts';

describe('testeur de post (M16)', () => {
  it('un post court n’est pas coupé', () => {
    expect(foldPost('Une phrase.\n\nUne autre.')).toEqual({ visible: 'Une phrase.\n\nUne autre.', folded: false });
  });

  it('coupe après trois lignes', () => {
    expect(foldPost('Ligne 1\nLigne 2\nLigne 3\nLigne 4')).toEqual({ visible: 'Ligne 1\nLigne 2\nLigne 3', folded: true });
  });

  it('coupe vers 210 caractères, sans couper un mot', () => {
    const text = `${'mot '.repeat(80)}fin`;
    const { visible, folded } = foldPost(text);
    expect(folded).toBe(true);
    expect(visible.length).toBeLessThanOrEqual(210);
    expect(visible.endsWith('mot')).toBe(true);
  });

  it('compte les caractères, les hashtags et les tournures « IA »', () => {
    const check = checkPost('Dans un monde où tout va vite, #prévention et #sécurité comptent.\n\nEt vous ?');
    expect(check.hashtags).toBe(2);
    expect(check.tooLong).toBe(false);
    expect(check.tells.map((t) => t.code)).toEqual(['stock_phrase', 'hollow_closing']);
    expect(checkPost('x'.repeat(3001)).tooLong).toBe(true);
  });
});

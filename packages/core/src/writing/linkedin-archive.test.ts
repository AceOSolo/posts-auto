import { describe, expect, it } from 'vitest';
import { isSharesFile, parseLinkedInShares, selectVoiceSamples } from './linkedin-archive.ts';

const LONG = 'Une phrase assez longue pour compter comme un vrai post publié sur LinkedIn. '.repeat(5).trim();

describe('fichier des partages de l’archive LinkedIn (M1)', () => {
  it('reconnaît le fichier, avec ou sans dossier', () => {
    expect(isSharesFile('Shares.csv')).toBe(true);
    expect(isSharesFile('Basic_LinkedInDataExport/Shares.csv')).toBe(true);
    expect(isSharesFile('Shares.csv.bak')).toBe(false);
    expect(isSharesFile('Messages.csv')).toBe(false);
  });

  it('lit la date et le texte, garde les retours à la ligne et rétablit les guillemets doublés', () => {
    const csv = '﻿Date,ShareLink,ShareCommentary,SharedUrl,MediaUrl,Visibility\n2026-03-12 08:15:02,https://x,"Première ligne\n\nUn ""mot"" cité",,,MEMBER_NETWORK\n2026-03-13 09:00,https://y,,https://article,,MEMBER_NETWORK';
    expect(parseLinkedInShares(csv)).toEqual([{ publishedAt: '2026-03-12T08:15:02Z', body: 'Première ligne\n\nUn "mot" cité' }]);
  });

  it('sans colonne de texte, rien', () => {
    expect(parseLinkedInShares('Date,Link\n2026-01-01,https://x')).toEqual([]);
    expect(parseLinkedInShares('')).toEqual([]);
  });

  it('garde les posts assez longs, sans doublon, les plus récents d’abord, 30 au plus', () => {
    const shares = [
      { publishedAt: '2026-01-01T00:00:00Z', body: LONG },
      { publishedAt: '2026-02-01T00:00:00Z', body: `${LONG} Février.` },
      { publishedAt: '2026-03-01T00:00:00Z', body: LONG.toUpperCase() },
      { publishedAt: '2026-04-01T00:00:00Z', body: 'Trop court.' },
    ];
    expect(selectVoiceSamples(shares).map((s) => s.publishedAt)).toEqual(['2026-03-01T00:00:00Z', '2026-02-01T00:00:00Z']);
    const many = Array.from({ length: 40 }, (_, i) => ({ publishedAt: `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`, body: `${LONG} n°${i}` }));
    expect(selectVoiceSamples(many)).toHaveLength(30);
  });
});

import { describe, expect, it } from 'vitest';
import { detectDelimiter, isoWeekNumber, mondayOfIsoWeek, parseCsv, subjectsOfCell, weekFromHeader } from './csv.ts';
import { type RowTarget, pamEntries, pastWeekColumns, proposedPlanYear, readPamLayout, readSubjectSheet } from './pam-import.ts';

describe('lecture CSV', () => {
  it('guillemets, guillemets doublés, retours à la ligne dans une cellule, BOM', () => {
    const csv = '﻿Compte,S47,S48\r\n"JP","Sujet 1\nSujet 2","Il a dit ""bonjour"""\r\nSecutop,,Salon\r\n';
    expect(parseCsv(csv)).toEqual([
      ['Compte', 'S47', 'S48'],
      ['JP', 'Sujet 1\nSujet 2', 'Il a dit "bonjour"'],
      ['Secutop', '', 'Salon'],
    ]);
  });

  it('reconnaît le séparateur « ; » d’Excel en français et la tabulation', () => {
    expect(detectDelimiter('Compte;S47;S48\nJP;a;b')).toBe(';');
    expect(detectDelimiter('Compte\tS47\tS48')).toBe('\t');
    expect(detectDelimiter('"a;b",c,d')).toBe(',');
    expect(parseCsv('a;b\n1;2\n\n;;\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('complète les lignes courtes', () => {
    expect(parseCsv('a,b,c\n1')).toEqual([
      ['a', 'b', 'c'],
      ['1', '', ''],
    ]);
  });
});

describe('en-têtes de semaine', () => {
  it.each([
    ['S47', '2026-11-16'],
    ['Semaine 1', '2025-12-29'],
    ['sem. 12', '2026-03-16'],
    ['2026-11-18', '2026-11-16'],
    ['18/11/2026', '2026-11-16'],
    ['18/11', '2026-11-16'],
    ['18.11.26', '2026-11-16'],
    ['18 nov.', '2026-11-16'],
    ['3 février 2027', '2027-02-01'],
    ['1 juillet', '2026-06-29'],
  ])('« %s » → semaine du %s', (header, monday) => {
    expect(weekFromHeader(header, 2026)).toBe(monday);
  });

  it.each(['Compte', 'Notes', 'S54', '32/13', '12 machin', ''])('« %s » n’est pas une semaine', (header) => {
    expect(weekFromHeader(header, 2026)).toBeNull();
  });

  it('numéros de semaine ISO', () => {
    expect(mondayOfIsoWeek(2026, 53)).toBe('2026-12-28');
    expect(mondayOfIsoWeek(2027, 53)).toBeNull();
    expect(isoWeekNumber('2026-11-16')).toBe(47);
  });

  it('une cellule peut contenir plusieurs sujets, un par ligne', () => {
    expect(subjectsOfCell('- Webinaire DUERP\n\n• Témoignage client  \n')).toEqual(['Webinaire DUERP', 'Témoignage client']);
  });
});

describe('import du planning (PLA-05)', () => {
  const table = parseCsv(
    [
      'PAM 2026,,,',
      'Ligne,S47,S48,Notes',
      'Jean-Pierre,Webinaire DUERP,"Rentrée\nRecrutement",',
      'Salons,,Preventica,',
      'Page Secutop,Offre SST,,à revoir',
      'Vide,,,',
    ].join('\n'),
  );

  it('repère l’en-tête, les semaines et les lignes utiles', () => {
    const layout = readPamLayout(table, 2026);
    expect(layout?.weekColumns.map((w) => [w.header, w.weekStart])).toEqual([
      ['S47', '2026-11-16'],
      ['S48', '2026-11-23'],
    ]);
    expect(layout?.rows.map((r) => r.label)).toEqual(['Jean-Pierre', 'Salons', 'Page Secutop']);
  });

  it('crée un sujet par ligne de cellule, selon le choix fait pour chaque ligne', () => {
    const layout = readPamLayout(table, 2026);
    if (layout === null) throw new Error('mise en page non reconnue');
    const targets = new Map<string, RowTarget>([
      ['Jean-Pierre', { kind: 'account', accountId: 'jp' }],
      ['Salons', { kind: 'event', label: 'Salons' }],
      ['Page Secutop', { kind: 'ignore' }],
    ]);
    expect(pamEntries(layout, targets).map((e) => [e.rowKind, e.accountId ?? e.rowLabel, e.weekStart, e.content, e.sourceRef])).toEqual([
      ['account', 'jp', '2026-11-16', 'Webinaire DUERP', 'Jean-Pierre | S47'],
      ['account', 'jp', '2026-11-23', 'Rentrée', 'Jean-Pierre | S48'],
      ['account', 'jp', '2026-11-23', 'Recrutement', 'Jean-Pierre | S48'],
      ['event', 'Salons', '2026-11-23', 'Preventica', 'Salons | S48'],
    ]);
  });

  it('un fichier sans colonnes de semaine n’est pas un planning', () => {
    expect(readPamLayout(parseCsv('Nom,Prénom\nDupont,Jean'), 2026)).toBeNull();
  });

  it('un plan à cheval sur deux années range janvier après décembre (A3-11)', () => {
    const weeks = (headers: string) => readPamLayout(parseCsv(`Ligne;${headers}\nJean-Pierre;a;b;c;d`), 2026)?.weekColumns.map((w) => w.weekStart);
    expect(weeks('S51;S52;S1;S2')).toEqual(['2026-12-14', '2026-12-21', '2027-01-04', '2027-01-11']);
    expect(weeks('21/12;28/12;04/01;11/01')).toEqual(['2026-12-21', '2026-12-28', '2027-01-04', '2027-01-11']);
    // Une année écrite dans l'en-tête fait foi.
    expect(weeks('S52;2027-01-04;2027-01-11;2027-01-18')).toEqual(['2026-12-21', '2027-01-04', '2027-01-11', '2027-01-18']);
  });

  describe('année proposée quand le fichier ne la donne pas (V1-06)', () => {
    const plan = (headers: string) => parseCsv(`Ligne;${headers}\nJean-Pierre;a;b;c;d`);
    const NOVEMBER = '2026-11-23';

    it('un plan de début d’année importé en fin d’année vise l’année suivante', () => {
      const table = plan('S1;S2;S3');
      const year = proposedPlanYear(table, NOVEMBER);
      expect(year).toBe(2027);
      expect(readPamLayout(table, year)?.weekColumns.map((w) => w.weekStart)).toEqual(['2027-01-04', '2027-01-11', '2027-01-18']);
    });

    it('les variantes sans année suivent la même règle', () => {
      expect(proposedPlanYear(plan('05/01;12/01;19/01'), NOVEMBER)).toBe(2027);
      expect(proposedPlanYear(plan('5 janvier;12 janvier;19 janvier'), NOVEMBER)).toBe(2027);
    });

    it('un plan en cours, à venir ou à cheval sur deux années garde l’année en cours', () => {
      expect(proposedPlanYear(plan('S47;S48;S49'), NOVEMBER)).toBe(2026);
      expect(proposedPlanYear(plan('S50;S51;S52'), NOVEMBER)).toBe(2026);
      expect(proposedPlanYear(plan('S51;S52;S1;S2'), NOVEMBER)).toBe(2026);
    });

    it('la dernière semaine d’une année ISO reste dans son année', () => {
      // Vendredi 1er janvier 2027 : semaine 53 de 2026, commencée le 28 décembre.
      expect(proposedPlanYear(plan('S1;S2;S3'), '2026-12-28')).toBe(2027);
      expect(proposedPlanYear(plan('S52;S53'), '2026-12-28')).toBe(2026);
    });

    it('une année écrite dans l’en-tête fait foi, même passée', () => {
      const table = plan('2026-01-05;2026-01-12');
      expect(proposedPlanYear(table, NOVEMBER)).toBe(2026);
      const layout = readPamLayout(table, 2026);
      if (layout === null) throw new Error('mise en page non reconnue');
      expect(pastWeekColumns(layout, NOVEMBER).map((w) => w.weekStart)).toEqual(['2026-01-05', '2026-01-12']);
    });

    it('signale seulement les semaines passées d’un plan en cours', () => {
      const layout = readPamLayout(plan('S47;S48;S49'), 2026);
      if (layout === null) throw new Error('mise en page non reconnue');
      expect(pastWeekColumns(layout, NOVEMBER).map((w) => w.header)).toEqual(['S47']);
    });
  });

  it('relit le fichier exporté par Rostra, sans l’état ajouté aux sujets (A3-12)', () => {
    expect(weekFromHeader('S48 (2026-11-23)', 2020)).toBe('2026-11-23');
    const exported = parseCsv('﻿Ligne;S48 (2026-11-23);S49 (2026-11-30)\nJean-Pierre;"Webinaire DUERP [prévu]\nRentrée [rédigé]";Salon [mis de côté]\n');
    const layout = readPamLayout(exported, 2026);
    if (layout === null) throw new Error('export non reconnu');
    expect(layout.weekColumns.map((w) => w.weekStart)).toEqual(['2026-11-23', '2026-11-30']);
    const entries = pamEntries(layout, new Map<string, RowTarget>([['Jean-Pierre', { kind: 'account', accountId: 'jp' }]]));
    expect(entries.map((e) => e.content)).toEqual(['Webinaire DUERP', 'Rentrée', 'Salon']);
  });

  it('un marqueur à compléter n’est pas pris pour un état d’export', () => {
    expect(subjectsOfCell('Webinaire le [À COMPLÉTER : date]')).toEqual(['Webinaire le [À COMPLÉTER : date]']);
  });
});

describe('import d’une banque de sujets (PLA-03)', () => {
  it('reconnaît les colonnes par leur nom et lit l’état « publié »', () => {
    const rows = readSubjectSheet(parseCsv('Edito LK\nThème;Sujet;Angle;Publié\nSST;Former ses salariés;Coût;oui\nDUERP;;;\nRPS;Prévenir le burn-out;;')) ?? [];
    expect(rows).toEqual([
      { subject: 'Former ses salariés', theme: 'SST', angle: 'Coût', format: null, offer: null, audience: null, published: true, sourceRef: 'ligne 3' },
      { subject: 'Prévenir le burn-out', theme: 'RPS', angle: null, format: null, offer: null, audience: null, published: false, sourceRef: 'ligne 5' },
    ]);
    expect(readSubjectSheet(parseCsv('a,b\n1,2'))).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { frenchDateTime, frenchHours, hourLabel, timeLabel } from './time-format.ts';

describe('format d’heure commun (V3-16)', () => {
  it('écrit l’heure d’une seule façon', () => {
    expect(hourLabel(9, 0)).toBe('9 h');
    expect(hourLabel(9, 5)).toBe('9 h 05');
    expect(hourLabel(14, 30)).toBe('14 h 30');
    expect(hourLabel(0, 0)).toBe('0 h');
    expect(timeLabel('09:00')).toBe('9 h');
    expect(timeLabel('07:30')).toBe('7 h 30');
  });

  it('réécrit les sorties d’Intl sans toucher aux dates', () => {
    expect(frenchHours('mardi 24 novembre à 09:05')).toBe('mardi 24 novembre à 9 h 05');
    expect(frenchHours('24 nov. 2026, 14:00')).toBe('24 nov. 2026, 14 h');
    expect(frenchHours('24/11/2026')).toBe('24/11/2026');
    expect(frenchHours('12:30:45')).toBe('12:30:45');
  });

  it.each([
    [{ dateStyle: 'medium', timeStyle: 'short' }, '24 nov. 2026, 9 h 05'],
    [{ dateStyle: 'long', timeStyle: 'short' }, '24 novembre 2026 à 9 h 05'],
    [{ weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }, 'mardi 24 novembre à 9 h 05'],
  ] as const)('format %# : aucune heure en « 09:05 »', (options, expected) => {
    expect(frenchDateTime({ ...options, timeZone: 'Europe/Paris' }).format(new Date('2026-11-24T08:05:00Z'))).toBe(expected);
  });
});

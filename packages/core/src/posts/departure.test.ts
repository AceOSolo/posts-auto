import { describe, expect, it } from 'vitest';
import { accountBlock, departureSentence } from './departure.ts';

const TZ = 'Europe/Paris';
// Lundi 16 novembre 2026, 10h00 à Paris.
const NOW = new Date('2026-11-16T09:00:00Z');
const at = (iso: string) => new Date(iso);

describe('phrase de départ quand rien ne peut partir (A2-11, A5-11)', () => {
  const tomorrow = at('2026-11-17T11:00:00Z');

  it.each([
    ['compte_en_pause', 'En attente : compte en pause'],
    ['compte_a_reconnecter', 'En attente : reconnectez le compte pour qu’il parte'],
    ['espace_en_pause', 'En attente : espace en pause'],
    ['paiement', 'En attente : publication suspendue jusqu’au règlement'],
    ['service_suspendu', 'En attente : service suspendu'],
  ] as const)('%s : aucune heure de départ annoncée', (block, sentence) => {
    expect(departureSentence({ status: 'valide', scheduledAt: tomorrow, block }, NOW, TZ)).toBe(sentence);
    expect(departureSentence({ status: 'valide', scheduledAt: at('2026-11-16T08:00:00Z'), block }, NOW, TZ)).toBe(sentence);
    expect(departureSentence({ status: 'a_valider', scheduledAt: tomorrow, block }, NOW, TZ)).toBe(sentence);
  });

  it('erreur en cours de reprise : annonce le prochain essai, ou ce qui le retient', () => {
    const nextAttemptAt = at('2026-11-16T10:00:00Z');
    expect(departureSentence({ status: 'erreur', scheduledAt: tomorrow, nextAttemptAt }, NOW, TZ)).toBe('Pas encore parti : nouvel essai automatique aujourd’hui à 11 h');
    expect(departureSentence({ status: 'erreur', scheduledAt: tomorrow, nextAttemptAt, block: 'compte_en_pause' }, NOW, TZ)).toBe('En attente : compte en pause');
    expect(departureSentence({ status: 'erreur', scheduledAt: tomorrow, block: 'compte_en_pause' }, NOW, TZ)).toBe('Erreur de publication : voir le détail');
  });

  it('dit quel compte peut publier, selon son mode', () => {
    expect(accountBlock('connected', 'auto')).toBeNull();
    expect(accountBlock('expiring', 'auto')).toBeNull();
    expect(accountBlock('expired', 'auto')).toBe('compte_a_reconnecter');
    expect(accountBlock('expired', 'manual')).toBeNull();
    expect(accountBlock('paused', 'manual')).toBe('compte_en_pause');
    expect(accountBlock('revoked', 'webhook')).toBe('compte_a_reconnecter');
  });
});

describe('phrase de départ (VAL-04)', () => {
  it('post validé pour demain midi', () => {
    expect(departureSentence({ status: 'valide', scheduledAt: at('2026-11-17T11:00:00Z') }, NOW, TZ)).toBe('Part demain à 12 h');
  });

  it('heure avec minutes, aujourd’hui', () => {
    expect(departureSentence({ status: 'valide', scheduledAt: at('2026-11-16T15:30:00Z') }, NOW, TZ)).toBe('Part aujourd’hui à 16 h 30');
  });

  it('jour de la semaine dans les 6 jours, date au-delà', () => {
    expect(departureSentence({ status: 'a_valider', scheduledAt: at('2026-11-19T08:00:00Z') }, NOW, TZ)).toBe('Partira jeudi à 9 h si validé');
    expect(departureSentence({ status: 'a_valider', scheduledAt: at('2026-11-30T11:00:00Z') }, NOW, TZ)).toBe(
      'Partira lundi 30 novembre à 12 h si validé',
    );
  });

  it('post replanifié faute de validation', () => {
    const sentence = departureSentence(
      { status: 'a_valider', scheduledAt: at('2026-11-17T11:00:00Z'), originalScheduledAt: at('2026-11-13T11:00:00Z'), rescheduleCount: 1 },
      NOW,
      TZ,
    );
    expect(sentence).toBe('Replanifié : créneau de vendredi 12 h manqué. Partira demain à 12 h si validé');
  });

  it('créneau passé sans validation', () => {
    expect(departureSentence({ status: 'a_valider', scheduledAt: at('2026-11-16T08:00:00Z') }, NOW, TZ)).toBe(
      'Créneau aujourd’hui à 9 h passé : partira dès validation, sinon sera replanifié',
    );
  });

  it('validé et dû : part dans quelques minutes', () => {
    expect(departureSentence({ status: 'valide', scheduledAt: at('2026-11-16T08:59:00Z') }, NOW, TZ)).toBe('Part dans quelques minutes');
  });

  it.each([
    ['publie', 'Publié hier à 12 h'],
    ['en_publication', 'Envoi à LinkedIn en cours'],
    ['erreur', 'Erreur de publication : voir le détail'],
    ['modif', 'Modification demandée : nouvelle version en préparation'],
    ['refuse', 'Refusé : un autre sujet va être proposé'],
    ['remplace', 'Remplacé par une nouvelle version'],
    ['abandonne', 'Sorti du circuit'],
    ['brouillon', 'En préparation'],
  ] as const)('%s', (status, sentence) => {
    expect(
      departureSentence({ status, scheduledAt: at('2026-11-15T11:00:00Z'), publishedAt: at('2026-11-15T11:00:00Z') }, NOW, TZ),
    ).toBe(sentence);
  });
});

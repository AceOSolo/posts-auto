import { PAUSED_BY_AGENCY } from '@posts-auto/services';
import { describe, expect, it } from 'vitest';
import { messageFor } from './messages.ts';

describe('messages après une action', () => {
  it('limite atteinte chez un client d’agence : le message neutre, sans formule ni abonnement', () => {
    expect(messageFor('redaction_en_pause')).toEqual({ tone: 'error', text: PAUSED_BY_AGENCY });
    expect(messageFor('redaction_en_pause')?.text).not.toMatch(/formule|abonnement/i);
  });
});

import { describe, expect, it } from 'vitest';
import { safeReturnPath } from './return-path.ts';

describe('adresse de retour après connexion', () => {
  it.each([
    ['/posts/123?action=modifier', '/posts/123?action=modifier'],
    ['/abonnement/w', '/abonnement/w'],
    ['/planning/w/semaine?semaine=2026-W48#lundi', '/planning/w/semaine?semaine=2026-W48#lundi'],
    ['/', '/'],
  ])('garde la page interne %s', (raw, expected) => expect(safeReturnPath(raw)).toBe(expected));

  it('retire le message d’une action passée', () => {
    expect(safeReturnPath('/posts/1?action=modifier&message=valide')).toBe('/posts/1?action=modifier');
    expect(safeReturnPath('/moi?message=nom-enregistre')).toBe('/moi');
  });

  it.each([
    'https://evil.example/',
    'http://evil.example',
    '//evil.example',
    '///evil.example',
    '/\\evil.example',
    '\\\\evil.example',
    '/.//evil.example',
    '/..//evil.example',
    '/a/..//evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    'javascript:alert(1)',
    'posts/123',
    '',
    '/connexion',
    '/connexion?retour=/x',
    '/connexion/code',
    '/CONNEXION/lien',
    '/api/stripe/webhook',
    '/_next/static/x.js',
  ])('refuse %j', (raw) => expect(safeReturnPath(raw)).toBeNull());

  it('refuse une adresse trop longue et ce qui n’est pas du texte', () => {
    expect(safeReturnPath(`/${'a'.repeat(1001)}`)).toBeNull();
    expect(safeReturnPath(undefined)).toBeNull();
    expect(safeReturnPath(['/posts/1'])).toBeNull();
  });
});

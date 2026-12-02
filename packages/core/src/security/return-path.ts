/**
 * Adresse de retour après la connexion : uniquement une page de l'application, jamais une
 * redirection ouverte. Refuse tout ce qu'un navigateur pourrait lire comme un autre site
 * (« //site », « /\site », « /.//site », caractères de contrôle) et les pages de connexion.
 */
const BASE = 'http://rostra.invalid';
export const RETURN_PATH_MAX = 1000;

export function safeReturnPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw === '' || raw.length > RETURN_PATH_MAX) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return null;
  if (!raw.startsWith('/') || raw.startsWith('//')) return null;
  let url: URL;
  try {
    url = new URL(raw, BASE);
  } catch {
    return null;
  }
  if (url.origin !== BASE || url.pathname.startsWith('//')) return null;
  const path = url.pathname.toLowerCase();
  if (path === '/connexion' || path.startsWith('/connexion/') || path.startsWith('/api/') || path.startsWith('/_next/')) return null;
  // Un message d'une action passée ne se réaffiche pas au retour.
  url.searchParams.delete('message');
  return `${url.pathname}${url.search}${url.hash}`;
}

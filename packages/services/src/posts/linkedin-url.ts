import { RefusedError } from '../errors.ts';

const LINKEDIN_POST_URL = /^https:\/\/(www\.)?linkedin\.com\/(feed\/update|posts)\/[\w:%.\-/]+$/;

/** Lien d'un post LinkedIn, sans ses paramètres de suivi ; refuse toute autre adresse. */
export function normalizeLinkedInPostUrl(rawUrl: string): string {
  const url = rawUrl.trim().split('?')[0] ?? '';
  if (!LINKEDIN_POST_URL.test(url)) throw new RefusedError('lien_linkedin_invalide', 'Collez le lien du post tel que LinkedIn l’affiche (linkedin.com/posts/… ou linkedin.com/feed/update/…).');
  return url;
}

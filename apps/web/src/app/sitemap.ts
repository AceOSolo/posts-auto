/** SIT-06 : plan du site public (le reste de l'application n'est pas indexé). */
import { loadLegalIdentity } from '@posts-auto/services';
import type { MetadataRoute } from 'next';
import { appUrl, database } from '../server/context.ts';

export const dynamic = 'force-dynamic';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const base = appUrl();
  // Seulement les pages indexables ; les pages légales y entrent une fois définitives.
  const legal = ['/mentions-legales', '/cgu', '/cgv', '/accord-sous-traitance', '/confidentialite', '/cookies', '/sous-traitants'];
  const final = await loadLegalIdentity(database()).then(
    (identity) => identity.final,
    () => false,
  );
  const pages = ['', '/tarifs', '/pme-eti', '/agences', '/confiance', '/testeur-post-linkedin', '/en', '/comment-fonctionne-la-redaction', ...(final ? legal : [])];
  return pages.map((path) => ({ url: `${base}${path || '/'}`, changeFrequency: path === '' ? 'weekly' : 'monthly', priority: path === '' ? 1 : 0.5 }));
}

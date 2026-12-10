import { appBrandFor } from '@posts-auto/services';
import type { Metadata } from 'next';
import { cache } from 'react';
import { database } from './context.ts';
import { currentSession } from './session.ts';

/** M12 / ROL-03 : marque d'agence vue par la personne connectée ; null : celle de Rostra. */
export const currentAppBrand = cache(async () => {
  const session = await currentSession();
  return session === null ? null : appBrandFor(database(), session.userId);
});

/** Titre d'une page placée au même niveau que le gabarit (app), dont le modèle de titre ne s'applique qu'aux pages en dessous. */
export async function brandedTitle(title: string): Promise<Metadata> {
  const brand = await currentAppBrand();
  return { title: brand === null ? title : { absolute: `${title} · ${brand.name}` } };
}

import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { appUrl } from '../../server/context.ts';
import { SiteFooter, SiteHeader } from './chrome.tsx';
import { editorName } from './legal.tsx';
import './vitrine.css';
import './vivant.css';

// L'adresse du site (APP_URL) n'est connue qu'au lancement : les pages sont rendues à la demande.
export const dynamic = 'force-dynamic';

/** SIT-06 : adresses canoniques et images de partage absolues. */
export function generateMetadata(): Metadata {
  return { metadataBase: new URL(appUrl()) };
}

/** Site vitrine et pages légales (SIT-01, SIT-04) : rendu serveur, lisible sans JavaScript, sans cookie. */
export default async function SiteLayout({ children }: { children: ReactNode }) {
  return (
    <div className="site">
      <SiteHeader locale="fr" />
      {children}
      <SiteFooter locale="fr" editor={await editorName()} />
    </div>
  );
}

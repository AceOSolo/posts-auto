import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { appUrl } from '../../server/context.ts';
import { SiteFooter, SiteHeader } from '../(site)/chrome.tsx';
import { editorName } from '../(site)/legal.tsx';
import '../(site)/vitrine.css';
import '../(site)/vivant.css';
import { DocumentLang } from './document-lang.tsx';

export const dynamic = 'force-dynamic';

export function generateMetadata(): Metadata {
  return { metadataBase: new URL(appUrl()) };
}

/** SIT-09 : version anglaise du site public, avec son en-tête et son pied de page. */
export default async function EnglishSiteLayout({ children }: { children: ReactNode }) {
  return (
    <div className="site">
      <DocumentLang lang="en" />
      <SiteHeader locale="en" />
      {children}
      <SiteFooter locale="en" editor={await editorName()} />
    </div>
  );
}

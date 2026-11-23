'use client';

import { useLayoutEffect } from 'react';

/**
 * Navigation sans rechargement vers ou depuis la version anglaise : la disposition racine
 * n'est pas rendue à nouveau, la langue du document suit donc ici.
 */
export function DocumentLang({ lang }: { lang: string }) {
  useLayoutEffect(() => {
    document.documentElement.lang = lang;
    return () => {
      document.documentElement.lang = 'fr';
    };
  }, [lang]);
  return null;
}

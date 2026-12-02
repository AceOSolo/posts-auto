'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { forgetStepAction } from './actions.ts';
import styles from './return-bar.module.css';

/**
 * Inutile sur le démarrage lui-même : la personne y voit déjà ses étapes. Y revenir clôt ce
 * détour : la barre ne réapparaît plus sur les pages suivantes (X2-07).
 */
export function ReturnBarView({ href, label, cta, done, mark }: { href: string; label: string; cta: string; done: boolean; mark: string }) {
  const pathname = usePathname();
  const back = /^\/demarrage\/[^/]+$/.test(pathname);
  const [closed, setClosed] = useState<string | null>(null);
  useEffect(() => {
    if (!back) return;
    setClosed(mark);
    void forgetStepAction(mark);
  }, [back, mark]);
  if (pathname.startsWith('/demarrage/') || closed === mark) return null;
  return (
    <nav aria-label="Démarrage" className={styles.bar}>
      <span className={done ? styles.done : undefined}>{label}</span>
      <Link href={href} className={done ? 'button primary' : 'button'}>
        {cta}
      </Link>
    </nav>
  );
}

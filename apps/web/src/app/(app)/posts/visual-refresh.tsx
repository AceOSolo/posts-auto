'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

const EVERY_MS = 20_000;

/**
 * Met la page à jour tant que le visuel est en préparation, sans la recharger : une correction
 * en cours de saisie reste à l'écran. Sans JavaScript, la balise de secours recharge la page.
 */
export function VisualRefresh() {
  const router = useRouter();
  useEffect(() => {
    const timer = setInterval(() => router.refresh(), EVERY_MS);
    return () => clearInterval(timer);
  }, [router]);
  return (
    <noscript>
      <meta httpEquiv="refresh" content="20" />
    </noscript>
  );
}

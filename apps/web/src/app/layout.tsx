import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import { connection } from 'next/server';
import type { ReactNode } from 'react';
import { preload } from 'react-dom';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'Rostra', template: '%s · Rostra' },
  description: 'Vos posts LinkedIn rédigés par l’IA, validés par chacun, publiés à l’heure.',
  applicationName: 'Rostra',
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // Couleur de la barre du navigateur : celle de l'en-tête (charte Rostra).
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#221e45' },
  ],
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // La CSP repose sur un nonce par requête : aucune page ne peut être figée à la compilation.
  await connection();
  const lang = (await headers()).get('x-rostra-lang') === 'en' ? 'en' : 'fr';
  // Polices de la charte, hébergées sur le site : chargées en priorité pour limiter le décalage d'affichage.
  preload('/fonts/bagel-fat-one-latin.woff2', { as: 'font', type: 'font/woff2', crossOrigin: 'anonymous' });
  preload('/fonts/schibsted-grotesk-latin.woff2', { as: 'font', type: 'font/woff2', crossOrigin: 'anonymous' });
  return (
    <html lang={lang}>
      <body>{children}</body>
    </html>
  );
}

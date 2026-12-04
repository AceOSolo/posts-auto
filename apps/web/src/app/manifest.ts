import type { MetadataRoute } from 'next';

/**
 * M6 (docs/cadrage/02-ce-qui-manque.md) : Rostra s'installe sur l'écran d'accueil du téléphone,
 * s'ouvre en plein écran sur l'Accueil, et peut y recevoir des notifications (NOT-02).
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'Rostra',
    short_name: 'Rostra',
    description: 'Vos posts LinkedIn rédigés, validés en un geste, publiés au bon moment.',
    lang: 'fr',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#fff4e2',
    theme_color: '#ffffff',
    icons: [
      { src: '/icones/rostra-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icones/rostra-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icones/rostra-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}

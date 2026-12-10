import type { NextConfig } from 'next';

const config: NextConfig = {
  // Les paquets du dépôt sont publiés en TypeScript source : Next.js les compile.
  transpilePackages: ['@posts-auto/ai', '@posts-auto/core', '@posts-auto/db', '@posts-auto/services', '@posts-auto/worker', '@posts-auto/linkedin', '@posts-auto/visuals'],
  // Pilote PostgreSQL et moteur de rendu des visuels (module natif) : chargés tels quels
  // côté serveur, jamais empaquetés.
  serverExternalPackages: ['pg', '@napi-rs/canvas', '@fontsource/inter', '@fontsource/montserrat', '@fontsource/lora'],
  poweredByHeader: false,
  // Ajout de photos depuis le téléphone (REC-11) : plusieurs images de 10 Mo au plus chacune.
  // M4 : une vidéo (200 Mo au plus) arrive par une route dédiée ; le proxy, qui voit passer chaque
  // requête, ne doit pas la tronquer (10 Mo par défaut). Caddy borne les autres adresses à 26 Mo.
  experimental: { serverActions: { bodySizeLimit: '25mb' }, proxyClientMaxBodySize: '205mb' },
  // SEC-06 : en-têtes de sécurité sur toutes les pages. La CSP, qui porte un nonce par requête,
  // est posée dans src/proxy.ts.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'same-origin' },
          // Micro autorisé pour le site lui-même seulement : dictée des demandes (IDE-05).
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=()' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
        ],
      },
      {
        // M6 : le service worker est toujours relu (jamais une ancienne version en cache) et
        // n'exécute que du code de Rostra.
        source: '/sw.js',
        headers: [
          { key: 'Content-Type', value: 'application/javascript; charset=utf-8' },
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Content-Security-Policy', value: "default-src 'self'; script-src 'self'" },
        ],
      },
    ];
  },
};

export default config;

/**
 * Icônes de l'application installée (M6) : générées à partir du symbole de la marque.
 * À relancer si le symbole change : `node apps/web/scripts/icones-application.mjs`.
 *
 * - rostra-192.png et rostra-512.png : symbole sur fond marbre, marge légère ;
 * - rostra-maskable-512.png : marge de sécurité de 20 % (Android découpe en cercle ou en carré) ;
 * - rostra-badge-96.png : silhouette blanche sur transparent, pour la barre d'état d'Android.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import sharp from 'sharp';

const root = new URL('../public/', import.meta.url);
const symbol = readFileSync(new URL('marque/rostra_symbole_couleur.svg', root));
const out = new URL('icones/', root);
mkdirSync(out, { recursive: true });
const MARBRE = { r: 0xff, g: 0xf4, b: 0xe2, alpha: 1 };

async function icon(size, padding, file) {
  const inner = Math.round(size * (1 - 2 * padding));
  const mark = await sharp(symbol, { density: 600 }).resize(inner, inner, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
  await sharp({ create: { width: size, height: size, channels: 4, background: MARBRE } })
    .composite([{ input: mark, gravity: 'centre' }])
    .png()
    .toFile(new URL(file, out).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
}

await icon(192, 0.12, 'rostra-192.png');
await icon(512, 0.12, 'rostra-512.png');
await icon(512, 0.2, 'rostra-maskable-512.png');

// Badge : la forme du symbole en blanc, sans fond.
const white = Buffer.from(symbol.toString('utf8').replace(/fill="#[0-9A-Fa-f]{3,8}"/g, 'fill="#FFFFFF"'));
await sharp(white, { density: 600 })
  .resize(96, 96, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
  .png()
  .toFile(new URL('rostra-badge-96.png', out).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
console.log('Icônes écrites dans public/icones/');

/**
 * Lecture d'un seul fichier dans une archive ZIP, sans dépendance : l'archive de données
 * LinkedIn (chantier M1) ne sert qu'à en extraire le fichier des partages. Les autres fichiers
 * (messages, relations, contacts) ne sont jamais décompressés.
 *
 * Archive tenue pour hostile : tailles contrôlées avant et pendant la décompression (bombe
 * ZIP), fichiers chiffrés et ZIP64 refusés.
 */
import { inflateRawSync } from 'node:zlib';

export class ZipError extends Error {}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
/** Fin de répertoire (22 octets) + commentaire de 65 535 octets au plus. */
const EOCD_SEARCH = 22 + 0xffff;

export function isZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/** Contenu du premier fichier dont le nom convient, ou null s'il n'y en a pas. */
export function extractZipEntry(bytes: Uint8Array, matches: (name: string) => boolean, maxBytes: number): Uint8Array | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (at: number) => {
    if (at < 0 || at + 4 > bytes.length) throw new ZipError('Archive ZIP tronquée.');
    return view.getUint32(at, true);
  };
  const u16 = (at: number) => {
    if (at < 0 || at + 2 > bytes.length) throw new ZipError('Archive ZIP tronquée.');
    return view.getUint16(at, true);
  };

  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - EOCD_SEARCH); at -= 1) {
    if (u32(at) === EOCD) {
      end = at;
      break;
    }
  }
  if (end === -1) throw new ZipError('Ce fichier n’est pas une archive ZIP lisible.');
  const count = u16(end + 10);
  let at = u32(end + 16);
  if (count === 0xffff || at === 0xffffffff) throw new ZipError('Archive ZIP trop volumineuse (format ZIP64 non pris en charge).');

  for (let i = 0; i < count; i += 1) {
    if (u32(at) !== CENTRAL) throw new ZipError('Archive ZIP abîmée.');
    const flags = u16(at + 8);
    const method = u16(at + 10);
    const compressed = u32(at + 20);
    const size = u32(at + 24);
    const nameLength = u16(at + 28);
    const next = at + 46 + nameLength + u16(at + 30) + u16(at + 32);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    const local = u32(at + 42);
    at = next;
    if (!matches(name)) continue;

    if ((flags & 0x1) !== 0) throw new ZipError('L’archive est protégée par un mot de passe.');
    if (size > maxBytes) throw new ZipError('Le fichier des partages est trop volumineux.');
    if (u32(local) !== LOCAL) throw new ZipError('Archive ZIP abîmée.');
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    if (start + compressed > bytes.length) throw new ZipError('Archive ZIP tronquée.');
    const data = bytes.subarray(start, start + compressed);
    if (method === 0) return data;
    if (method !== 8) throw new ZipError('Méthode de compression non prise en charge.');
    try {
      return inflateRawSync(data, { maxOutputLength: maxBytes });
    } catch {
      throw new ZipError('Le fichier des partages n’a pas pu être décompressé.');
    }
  }
  return null;
}

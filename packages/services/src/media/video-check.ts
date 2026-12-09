/**
 * M4 : contrôle d'une vidéo fournie par le client, avant tout envoi à LinkedIn. Seul le MP4 est
 * accepté (l'API Videos le demande) ; la durée se lit dans la boîte « mvhd » du fichier.
 */
import { VIDEO_LIMITS } from '@posts-auto/linkedin';

/** Plafond de Rostra, sous celui de LinkedIn (500 Mo) : l'envoi passe par le serveur. */
export const MAX_VIDEO_BYTES = 200 * 1024 * 1024;

export type VideoCheck =
  | { readonly ok: true; readonly mime: 'video/mp4'; readonly seconds: number }
  | { readonly ok: false; readonly code: 'video_unsupported' | 'video_too_small' | 'video_too_large' | 'video_too_short' | 'video_too_long' | 'video_unreadable' };

const ascii = (bytes: Uint8Array, at: number) => String.fromCharCode(bytes[at] ?? 0, bytes[at + 1] ?? 0, bytes[at + 2] ?? 0, bytes[at + 3] ?? 0);

/** Boîtes enfants de [start, end) : type et bornes du contenu. */
function* boxes(bytes: Uint8Array, start: number, end: number): Generator<{ type: string; body: number; end: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = start;
  while (at + 8 <= end) {
    let size = view.getUint32(at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > end) return;
      size = Number(view.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) return;
    yield { type: ascii(bytes, at + 4), body: at + header, end: at + size };
    at += size;
  }
}

/** Durée en secondes, lue dans moov/mvhd ; `null` si le fichier ne la donne pas. */
export function mp4DurationSeconds(bytes: Uint8Array): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const top of boxes(bytes, 0, bytes.length)) {
    if (top.type !== 'moov') continue;
    for (const child of boxes(bytes, top.body, top.end)) {
      if (child.type !== 'mvhd') continue;
      const version = bytes[child.body];
      if (version === 1) {
        if (child.body + 32 > child.end) return null;
        const timescale = view.getUint32(child.body + 20);
        const duration = Number(view.getBigUint64(child.body + 24));
        return timescale > 0 ? duration / timescale : null;
      }
      if (child.body + 20 > child.end) return null;
      const timescale = view.getUint32(child.body + 12);
      const duration = view.getUint32(child.body + 16);
      return timescale > 0 ? duration / timescale : null;
    }
  }
  return null;
}

export function checkVideo(bytes: Uint8Array): VideoCheck {
  if (bytes.length > MAX_VIDEO_BYTES) return { ok: false, code: 'video_too_large' };
  // MP4 : la première boîte est « ftyp », et sa marque n'est pas QuickTime (« qt  », iPhone en HEVC).
  if (bytes.length < 12 || ascii(bytes, 4) !== 'ftyp' || ascii(bytes, 8) === 'qt  ') return { ok: false, code: 'video_unsupported' };
  if (bytes.length < VIDEO_LIMITS.minBytes) return { ok: false, code: 'video_too_small' };
  const seconds = mp4DurationSeconds(bytes);
  if (seconds === null) return { ok: false, code: 'video_unreadable' };
  if (seconds < VIDEO_LIMITS.minSeconds) return { ok: false, code: 'video_too_short' };
  if (seconds > VIDEO_LIMITS.maxSeconds) return { ok: false, code: 'video_too_long' };
  return { ok: true, mime: 'video/mp4', seconds };
}

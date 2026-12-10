/**
 * Réponse d'un média privé, entier ou par morceaux : une vidéo (M4) se lit par intervalles
 * (« Range: bytes=a-b »), que Safari exige. Un seul intervalle est servi.
 */
export function mediaResponse(request: Request, bytes: Uint8Array, headers: Record<string, string>): Response {
  const range = byteRange(request.headers.get('range'), bytes.length);
  if (range === null) return new Response(new Uint8Array(bytes), { headers: { ...headers, 'Accept-Ranges': 'bytes' } });
  return new Response(new Uint8Array(bytes.subarray(range.start, range.end + 1)), {
    status: 206,
    headers: { ...headers, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${range.start}-${range.end}/${bytes.length}` },
  });
}

/**
 * Même réponse, lue en flux depuis le stockage : seul l'intervalle demandé est lu, jamais le
 * fichier entier (une vidéo fait jusqu'à 200 Mo et le navigateur la demande par morceaux).
 */
export function streamedMediaResponse(
  request: Request,
  size: number,
  open: (range: { readonly start: number; readonly end: number }) => ReadableStream<Uint8Array>,
  headers: Record<string, string>,
): Response {
  const range = byteRange(request.headers.get('range'), size);
  if (range === null) {
    return new Response(size === 0 ? null : open({ start: 0, end: size - 1 }), { headers: { ...headers, 'Accept-Ranges': 'bytes', 'Content-Length': String(size) } });
  }
  return new Response(open(range), {
    status: 206,
    headers: { ...headers, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${range.start}-${range.end}/${size}`, 'Content-Length': String(range.end - range.start + 1) },
  });
}

export function byteRange(header: string | null, size: number): { start: number; end: number } | null {
  const match = header === null ? null : /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null || (match[1] === '' && match[2] === '')) return null;
  const start = match[1] === '' ? Math.max(0, size - Number(match[2])) : Number(match[1]);
  const end = match[1] === '' || match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  return start <= end && start < size ? { start, end } : null;
}

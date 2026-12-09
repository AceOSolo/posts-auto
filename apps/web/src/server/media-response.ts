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

export function byteRange(header: string | null, size: number): { start: number; end: number } | null {
  const match = header === null ? null : /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null || (match[1] === '' && match[2] === '')) return null;
  const start = match[1] === '' ? Math.max(0, size - Number(match[2])) : Number(match[1]);
  const end = match[1] === '' || match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  return start <= end && start < size ? { start, end } : null;
}

import { describe, expect, it } from 'vitest';
import { byteRange, mediaResponse } from './media-response.ts';

describe('lecture d’une vidéo par morceaux (M4)', () => {
  it('lit les intervalles « bytes=a-b », « a- » et « -n », et ignore les autres', () => {
    expect(byteRange('bytes=0-1', 10)).toEqual({ start: 0, end: 1 });
    expect(byteRange('bytes=4-', 10)).toEqual({ start: 4, end: 9 });
    expect(byteRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
    expect(byteRange('bytes=5-99', 10)).toEqual({ start: 5, end: 9 });
    for (const header of [null, 'bytes=-', 'bytes=12-', 'bytes=0-1,4-5', 'items=0-1']) expect(byteRange(header, 10)).toBeNull();
  });

  it('206 avec Content-Range pour un intervalle, 200 sinon', async () => {
    const bytes = new Uint8Array([0, 1, 2, 3, 4, 5]);
    const partial = mediaResponse(new Request('https://app.example/media/x', { headers: { range: 'bytes=2-3' } }), bytes, { 'Content-Type': 'video/mp4' });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 2-3/6');
    expect([...new Uint8Array(await partial.arrayBuffer())]).toEqual([2, 3]);
    const whole = mediaResponse(new Request('https://app.example/media/x'), bytes, { 'Content-Type': 'video/mp4' });
    expect(whole.status).toBe(200);
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
  });
});

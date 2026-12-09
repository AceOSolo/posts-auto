import { describe, expect, it } from 'vitest';
import { fakeMp4 } from './fake-mp4.ts';
import { checkVideo, mp4DurationSeconds } from './video-check.ts';

describe('contrôle d’une vidéo (M4)', () => {
  it('lit la durée dans mvhd, versions 0 et 1', () => {
    expect(mp4DurationSeconds(fakeMp4(30))).toBe(30);
    expect(mp4DurationSeconds(fakeMp4(312.5, { version: 1 }))).toBe(312.5);
  });

  it('accepte un MP4 de 3 s à 30 min, de 75 Ko à 200 Mo', () => {
    expect(checkVideo(fakeMp4(30))).toEqual({ ok: true, mime: 'video/mp4', seconds: 30 });
  });

  it('refuse avec un motif précis : autre format, QuickTime, trop court, trop long, trop léger, sans durée', () => {
    expect(checkVideo(new Uint8Array(Buffer.from('GIF89a'.padEnd(200_000, 'x'))))).toMatchObject({ code: 'video_unsupported' });
    expect(checkVideo(fakeMp4(30, { brand: 'qt  ' }))).toMatchObject({ code: 'video_unsupported' });
    expect(checkVideo(fakeMp4(2))).toMatchObject({ code: 'video_too_short' });
    expect(checkVideo(fakeMp4(31 * 60))).toMatchObject({ code: 'video_too_long' });
    expect(checkVideo(fakeMp4(30, { size: 10_000 }))).toMatchObject({ code: 'video_too_small' });
    const noMoov = fakeMp4(30);
    noMoov.set(Buffer.from('free', 'ascii'), 28 + 4);
    expect(checkVideo(noMoov)).toMatchObject({ code: 'video_unreadable' });
  });
});

/**
 * Pour les tests (M4) : un MP4 minimal, sans image, dont la durée se lit (ftyp, moov/mvhd en
 * version 0 ou 1), complété par des données pour atteindre la taille voulue.
 */
export function fakeMp4(seconds: number, options: { size?: number; brand?: string; version?: 0 | 1 } = {}): Uint8Array {
  const box = (type: string, body: Uint8Array) => {
    const out = new Uint8Array(8 + body.length);
    new DataView(out.buffer).setUint32(0, out.length);
    out.set(Buffer.from(type, 'ascii'), 4);
    out.set(body, 8);
    return out;
  };
  const ftyp = box('ftyp', Buffer.from(`${options.brand ?? 'isom'}\0\0\0\0isomiso2mp41`, 'binary'));
  const version = options.version ?? 0;
  const mvhd = new Uint8Array(version === 1 ? 108 : 96);
  const view = new DataView(mvhd.buffer);
  mvhd[0] = version;
  if (version === 1) {
    view.setUint32(20, 1000);
    view.setBigUint64(24, BigInt(Math.round(seconds * 1000)));
  } else {
    view.setUint32(12, 600);
    view.setUint32(16, Math.round(seconds * 600));
  }
  const moov = box('moov', box('mvhd', mvhd));
  const head = new Uint8Array([...ftyp, ...moov]);
  const size = options.size ?? 100 * 1024;
  const mdat = box('mdat', new Uint8Array(Math.max(0, size - head.length - 8)));
  return new Uint8Array([...head, ...mdat]);
}


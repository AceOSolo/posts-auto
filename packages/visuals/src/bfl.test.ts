import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import { BFL_BASE_URL, BflImageGenerator, bflSize } from './bfl.ts';

async function jpeg(): Promise<Uint8Array> {
  const canvas = createCanvas(32, 32);
  canvas.getContext('2d').fillRect(0, 0, 32, 32);
  return new Uint8Array(await canvas.encode('jpeg'));
}

const POLL = 'https://api.eu.bfl.ai/v1/get_result?id=t-1';
const SAMPLE = 'https://delivery-eu1.bfl.ai/results/t-1/sample.jpeg?sig=abc';

/** Faux Black Forest Labs : soumission, états successifs du suivi, puis le fichier. */
function fakeBfl(states: readonly unknown[], options: { submitStatus?: number; submit?: Record<string, unknown>; model?: string } = {}) {
  const calls: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
  let poll = 0;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (init?.method === 'POST') {
      if (options.submitStatus) return Response.json({ detail: 'refusé' }, { status: options.submitStatus });
      return Response.json(options.submit ?? { id: 't-1', polling_url: POLL, cost: 3 });
    }
    if (url.includes('get_result')) {
      const state = states[Math.min(poll, states.length - 1)];
      poll += 1;
      return Response.json(state);
    }
    return new Response(Buffer.from(await jpeg()));
  }) as typeof fetch;
  const generator = new BflImageGenerator({ apiKey: 'k-1', fetch: fetcher, sleep: async () => undefined, pollIntervalMs: 1, ...(options.model && { model: options.model }) });
  return { generator, calls };
}

const ready = { id: 't-1', status: 'Ready', result: { sample: SAMPLE } };

describe('connecteur Black Forest Labs (VIS-05)', () => {
  it('soumet en Europe, suit la tâche, télécharge sans la clé, compte le coût annoncé', async () => {
    const { generator, calls } = fakeBfl([{ status: 'Pending' }, { status: 'Generating' }, ready]);
    const image = await generator.generate({ subject: 'Bureau', width: 1080, height: 1350 });
    expect(image).toMatchObject({ mime: 'image/jpeg', provider: 'bfl', model: 'flux-2-pro', costUsd: 0.03 });
    expect(calls[0]).toMatchObject({ url: `${BFL_BASE_URL}/v1/flux-2-pro`, method: 'POST', headers: { 'x-key': 'k-1' } });
    expect(calls[0]?.body).toEqual({ prompt: image.prompt, width: 912, height: 1136, output_format: 'jpeg', safety_tolerance: 2 });
    expect(calls.filter((c) => c.url === POLL)).toHaveLength(3);
    expect(calls.at(-1)?.url).toBe(SAMPLE);
    expect(calls.at(-1)?.headers).not.toHaveProperty('x-key');
  });

  it('le coût réglé au suivi l’emporte sur l’estimation de la soumission', async () => {
    const { generator } = fakeBfl([{ ...ready, cost: 4.5 }]);
    expect((await generator.generate({ subject: 'x', width: 1080, height: 1080 })).costUsd).toBe(0.045);
  });

  it('FLUX 3 : proportion et résolution plutôt que dimensions', async () => {
    const { generator, calls } = fakeBfl([ready], { model: 'flux-3-image' });
    await generator.generate({ subject: 'x', width: 1080, height: 1350 });
    expect(calls[0]?.body).toMatchObject({ aspect_ratio: '4:5', resolution: '1k' });
    expect(calls[0]?.body).not.toHaveProperty('width');
  });

  it('dimensions : un mégapixel au plus, multiples de 16', () => {
    expect(bflSize(1080, 1080)).toEqual({ width: 1024, height: 1024 });
    expect(bflSize(640, 400)).toEqual({ width: 640, height: 400 });
    const { width, height } = bflSize(1920, 1080);
    expect(width % 16).toBe(0);
    expect(height % 16).toBe(0);
    expect(width * height).toBeLessThanOrEqual(1_048_576);
  });

  it('ne suit que des adresses en bfl.ai', async () => {
    const { generator, calls } = fakeBfl([ready], { submit: { id: 't-1', polling_url: 'http://169.254.169.254/latest' } });
    await generator.generate({ subject: 'x', width: 10, height: 10 });
    expect(calls[1]?.url).toBe(`${BFL_BASE_URL}/v1/get_result?id=t-1`);
    const evil = fakeBfl([{ status: 'Ready', result: { sample: 'https://bfl.ai.example.com/x.jpg' } }]);
    await expect(evil.generator.generate({ subject: 'x', width: 10, height: 10 })).rejects.toMatchObject({ message: expect.stringMatching(/sans adresse/) });
  });

  it('distingue crédits, clé, modération, échec et panne', async () => {
    const x = { subject: 'x', width: 10, height: 10 };
    await expect(fakeBfl([], { submitStatus: 402 }).generator.generate(x)).rejects.toMatchObject({ reason: 'balance', retryable: false });
    await expect(fakeBfl([], { submitStatus: 403 }).generator.generate(x)).rejects.toMatchObject({ reason: 'auth' });
    await expect(fakeBfl([], { submitStatus: 422 }).generator.generate(x)).rejects.toMatchObject({ reason: 'request' });
    await expect(fakeBfl([], { submitStatus: 429 }).generator.generate(x)).rejects.toMatchObject({ reason: 'unavailable', retryable: true });
    await expect(fakeBfl([{ status: 'Content Moderated', result: null }]).generator.generate(x)).rejects.toMatchObject({ reason: 'moderation' });
    await expect(fakeBfl([{ status: 'Request Moderated' }]).generator.generate(x)).rejects.toMatchObject({ reason: 'moderation' });
    await expect(fakeBfl([{ status: 'Error' }]).generator.generate(x)).rejects.toMatchObject({ reason: 'unavailable', retryable: true });
  });
});

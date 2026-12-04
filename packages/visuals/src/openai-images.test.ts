import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import { IMAGE_RULES } from './image-generator.ts';
import { OPENAI_BASE_URL, OpenAiImageGenerator } from './openai-images.ts';

async function jpegBase64(): Promise<string> {
  const canvas = createCanvas(32, 32);
  canvas.getContext('2d').fillRect(0, 0, 32, 32);
  return Buffer.from(await canvas.encode('jpeg')).toString('base64');
}

function fakeOpenAi(reply: () => Promise<Response> | Response) {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return reply();
  }) as typeof fetch;
  return { generator: new OpenAiImageGenerator({ apiKey: 'sk-test', costUsd: 0.05, fetch: fetcher }), calls };
}

const error = (status: number, body: Record<string, unknown>) => () => Response.json({ error: body }, { status });

describe('connecteur OpenAI (VIS-05)', () => {
  it('demande une image JPEG au format le plus proche et la décode', async () => {
    const b64 = await jpegBase64();
    const { generator, calls } = fakeOpenAi(() => Response.json({ created: 1, data: [{ b64_json: b64 }] }));
    const image = await generator.generate({ subject: 'Atelier lumineux', width: 1080, height: 720 });
    expect(image).toMatchObject({ mime: 'image/jpeg', provider: 'openai', model: 'gpt-image-2.6-flare', costUsd: 0.05, prompt: `Atelier lumineux. ${IMAGE_RULES}` });
    expect(calls[0]?.url).toBe(`${OPENAI_BASE_URL}/images/generations`);
    expect(calls[0]?.headers).toMatchObject({ Authorization: 'Bearer sk-test' });
    expect(calls[0]?.body).toEqual({ model: 'gpt-image-2.6-flare', prompt: image.prompt, size: '1536x1024', quality: 'medium', n: 1, output_format: 'jpeg', output_compression: 90, moderation: 'auto' });
  });

  it('format portrait et carré', async () => {
    const b64 = await jpegBase64();
    const { generator, calls } = fakeOpenAi(() => Response.json({ data: [{ b64_json: b64 }] }));
    await generator.generate({ subject: 'x', width: 1080, height: 1350 });
    await generator.generate({ subject: 'x', width: 1080, height: 1080 });
    expect(calls.map((c) => c.body['size'])).toEqual(['1024x1536', '1024x1024']);
  });

  it('distingue clé, solde, débit, modération et demande refusée', async () => {
    const x = { subject: 'x', width: 10, height: 10 };
    await expect(fakeOpenAi(error(401, { message: 'Incorrect API key provided' })).generator.generate(x)).rejects.toMatchObject({ reason: 'auth', retryable: false });
    await expect(fakeOpenAi(error(429, { code: 'credit_balance_exhausted', message: 'no prepaid credits' })).generator.generate(x)).rejects.toMatchObject({ reason: 'balance', retryable: false });
    await expect(fakeOpenAi(error(429, { type: 'insufficient_quota' })).generator.generate(x)).rejects.toMatchObject({ reason: 'balance' });
    await expect(fakeOpenAi(error(429, { code: 'organization_spend_limit_exceeded' })).generator.generate(x)).rejects.toMatchObject({ reason: 'balance' });
    await expect(fakeOpenAi(error(429, { type: 'rate_limit_error', code: 'slow_down' })).generator.generate(x)).rejects.toMatchObject({ reason: 'unavailable', retryable: true });
    await expect(fakeOpenAi(error(400, { code: 'moderation_blocked', message: 'Your request was rejected by the safety system' })).generator.generate(x)).rejects.toMatchObject({ reason: 'moderation' });
    await expect(fakeOpenAi(error(400, { message: 'Invalid size' })).generator.generate(x)).rejects.toMatchObject({ reason: 'request', retryable: false, message: expect.stringMatching(/Invalid size/) });
    await expect(fakeOpenAi(error(403, { message: 'organization must be verified' })).generator.generate(x)).rejects.toMatchObject({ reason: 'auth' });
    await expect(fakeOpenAi(() => new Response('oups', { status: 503 })).generator.generate(x)).rejects.toMatchObject({ reason: 'unavailable', retryable: true });
    await expect(fakeOpenAi(() => Response.json({ data: [] })).generator.generate(x)).rejects.toMatchObject({ message: expect.stringMatching(/sans image/) });
  });
});

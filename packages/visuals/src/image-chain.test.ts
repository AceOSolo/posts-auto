import { describe, expect, it } from 'vitest';
import { imageGeneratorFromEnv, imageProvidersFromEnv, missingImageKeys } from './generators.ts';
import { HiggsfieldImageGenerator } from './higgsfield.ts';
import { type ImageProviderIncident, ImageGeneratorChain } from './image-chain.ts';
import { FakeImageGenerator, type GeneratedImage, type ImageFailureCause, type ImageGenerator, ImageGenerationError } from './image-generator.ts';
import { OpenAiImageGenerator } from './openai-images.ts';
import { BflImageGenerator } from './bfl.ts';

/** Fournisseur scripté : chaque appel prend la réponse suivante (la dernière se répète). */
function scripted(provider: string, outcomes: readonly (ImageFailureCause | 'ok')[]) {
  let call = 0;
  const generator: ImageGenerator & { calls: () => number } = {
    provider,
    calls: () => call,
    async generate(): Promise<GeneratedImage> {
      const outcome = outcomes[Math.min(call, outcomes.length - 1)];
      call += 1;
      if (outcome === 'ok') return { bytes: new Uint8Array([1]), mime: 'image/jpeg', provider, model: `${provider}-m`, prompt: 'p', costUsd: 0.01 };
      throw new ImageGenerationError(`${outcome} chez ${provider}`, outcome === 'unavailable', outcome);
    },
  };
  return generator;
}

const request = { subject: 'Bureau', width: 1080, height: 1080 };

describe('chaîne de générateurs', () => {
  it('le premier fournisseur qui répond fournit l’image, avec son nom et son coût', async () => {
    const a = scripted('a', ['unavailable']);
    const b = scripted('b', ['ok']);
    const image = await new ImageGeneratorChain([a, b]).generate(request);
    expect(image).toMatchObject({ provider: 'b', model: 'b-m', costUsd: 0.01 });
    expect([a.calls(), b.calls()]).toEqual([1, 1]);
  });

  it('solde vide ou clé refusée : fournisseur mis de côté aussitôt, et signalé', async () => {
    let now = new Date('2026-12-04T10:00:00Z');
    const incidents: ImageProviderIncident[] = [];
    const a = scripted('a', ['balance', 'ok']);
    const b = scripted('b', ['ok']);
    const chain = new ImageGeneratorChain([a, b], { clock: () => now, onIncident: (i) => incidents.push(i), accountPauseMinutes: 30 });
    await chain.generate(request);
    expect(incidents).toEqual([{ provider: 'a', reason: 'balance', message: 'balance chez a', pausedUntil: new Date('2026-12-04T10:30:00Z') }]);
    expect(chain.paused(now)).toEqual([{ provider: 'a', until: new Date('2026-12-04T10:30:00Z') }]);
    await chain.generate(request);
    expect(a.calls()).toBe(1);
    // La mise de côté finie, il est de nouveau essayé en premier.
    now = new Date('2026-12-04T10:31:00Z');
    expect((await chain.generate(request)).provider).toBe('a');
    expect(chain.paused(now)).toEqual([]);
  });

  it('panne : mis de côté après trois échecs de suite seulement', async () => {
    const incidents: ImageProviderIncident[] = [];
    const a = scripted('a', ['unavailable']);
    const b = scripted('b', ['ok']);
    const chain = new ImageGeneratorChain([a, b], { onIncident: (i) => incidents.push(i), failuresBeforePause: 3 });
    for (let i = 0; i < 4; i += 1) await chain.generate(request);
    expect(a.calls()).toBe(3);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ provider: 'a', reason: 'unavailable' });
  });

  it('un refus de modération passe au suivant sans pénaliser le fournisseur', async () => {
    const incidents: ImageProviderIncident[] = [];
    const a = scripted('a', ['moderation']);
    const b = scripted('b', ['ok']);
    const chain = new ImageGeneratorChain([a, b], { onIncident: (i) => incidents.push(i), failuresBeforePause: 1 });
    for (let i = 0; i < 3; i += 1) await chain.generate(request);
    expect(a.calls()).toBe(3);
    expect(incidents).toEqual([]);
  });

  it('tous en échec : une erreur qui les cite tous', async () => {
    const chain = new ImageGeneratorChain([scripted('a', ['balance']), scripted('b', ['unavailable'])]);
    const error = await chain.generate(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImageGenerationError);
    expect(error).toMatchObject({ retryable: true, reason: 'unavailable', message: expect.stringMatching(/a : balance chez a ; b : unavailable chez b/) });
    const moderated = await new ImageGeneratorChain([scripted('a', ['moderation']), scripted('b', ['moderation'])]).generate(request).catch((e: unknown) => e);
    expect(moderated).toMatchObject({ reason: 'moderation' });
  });

  it('un seul fournisseur : son erreur telle quelle, préfixée de son nom', async () => {
    await expect(new ImageGeneratorChain([scripted('a', ['auth'])]).generate(request)).rejects.toMatchObject({ message: 'a : auth chez a', reason: 'auth' });
  });

  it('tous de côté : ils sont tout de même essayés', async () => {
    const a = scripted('a', ['balance', 'ok']);
    const chain = new ImageGeneratorChain([a]);
    await expect(chain.generate(request)).rejects.toBeInstanceOf(ImageGenerationError);
    expect((await chain.generate(request)).provider).toBe('a');
  });

  it('une erreur inattendue compte comme une panne', async () => {
    const broken: ImageGenerator = { provider: 'x', generate: async () => Promise.reject(new TypeError('boom')) };
    await expect(new ImageGeneratorChain([broken]).generate(request)).rejects.toMatchObject({ message: 'x : boom', retryable: true, reason: 'unavailable' });
  });
});

describe('choix des générateurs par l’environnement', () => {
  const keys = { HIGGSFIELD_API_KEY_ID: 'a', HIGGSFIELD_API_KEY_SECRET: 'b', OPENAI_API_KEY: 'sk', BFL_API_KEY: 'k' };

  it('liste ordonnée, sans doublon ni nom inconnu', () => {
    expect(imageProvidersFromEnv({ IMAGE_MODE: ' OpenAI , bfl,inconnu,openai, higgsfield' })).toEqual(['openai', 'bfl', 'higgsfield']);
    expect(imageProvidersFromEnv({ IMAGE_MODE: 'none' })).toEqual([]);
    expect(missingImageKeys('higgsfield', { HIGGSFIELD_API_KEY_ID: 'a' })).toEqual(['HIGGSFIELD_API_KEY_SECRET']);
  });

  it('sans fournisseur utilisable : pas d’image générée', () => {
    expect(imageGeneratorFromEnv({})).toBeNull();
    expect(imageGeneratorFromEnv({ IMAGE_MODE: 'none' })).toBeNull();
    expect(imageGeneratorFromEnv({ IMAGE_MODE: 'higgsfield,openai' })).toBeNull();
  });

  it('le simulateur seul reste le simulateur', () => {
    expect(imageGeneratorFromEnv({ IMAGE_MODE: 'fake' })).toBeInstanceOf(FakeImageGenerator);
  });

  it('chaîne dans l’ordre demandé ; un fournisseur sans clé est laissé de côté', () => {
    const chain = imageGeneratorFromEnv({ ...keys, IMAGE_MODE: 'bfl,higgsfield,openai', OPENAI_API_KEY: '' }) as ImageGeneratorChain;
    expect(chain).toBeInstanceOf(ImageGeneratorChain);
    expect(chain.generators.map((g) => g.provider)).toEqual(['bfl', 'higgsfield']);
    expect(chain.provider).toBe('bfl > higgsfield');
  });

  it('réglages propres à chaque fournisseur', () => {
    const chain = imageGeneratorFromEnv({
      ...keys,
      IMAGE_MODE: 'higgsfield,openai,bfl',
      HIGGSFIELD_MODEL: 'qwen/image-3',
      OPENAI_IMAGE_MODEL: 'gpt-image-2.6-sunburst',
      OPENAI_IMAGE_QUALITY: 'inconnue',
      BFL_MODEL: 'flux-3-image',
    }) as ImageGeneratorChain;
    const [higgsfield, openai, bfl] = chain.generators;
    expect(higgsfield).toBeInstanceOf(HiggsfieldImageGenerator);
    expect((higgsfield as HiggsfieldImageGenerator).model).toBe('qwen/image-3');
    expect(openai).toBeInstanceOf(OpenAiImageGenerator);
    expect((openai as OpenAiImageGenerator).model).toBe('gpt-image-2.6-sunburst');
    expect(bfl).toBeInstanceOf(BflImageGenerator);
    expect((bfl as BflImageGenerator).model).toBe('flux-3-image');
  });
});

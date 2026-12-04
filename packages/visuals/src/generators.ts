import { BflImageGenerator } from './bfl.ts';
import { HiggsfieldImageGenerator } from './higgsfield.ts';
import { type ImageChainOptions, ImageGeneratorChain } from './image-chain.ts';
import { FakeImageGenerator, type ImageGenerator } from './image-generator.ts';
import { OPENAI_IMAGE_QUALITIES, type OpenAiImageQuality, OpenAiImageGenerator } from './openai-images.ts';

type Env = Readonly<Record<string, string | undefined>>;

export const IMAGE_PROVIDERS = ['higgsfield', 'openai', 'bfl', 'fake'] as const;
export type ImageProviderName = (typeof IMAGE_PROVIDERS)[number];

/** Fournisseurs demandés par IMAGE_MODE, dans l'ordre, sans doublon ; les noms inconnus sont ignorés. */
export function imageProvidersFromEnv(env: Env): ImageProviderName[] {
  const names = (env['IMAGE_MODE'] ?? '')
    .split(',')
    .map((n) => n.trim().toLowerCase())
    .filter((n): n is ImageProviderName => (IMAGE_PROVIDERS as readonly string[]).includes(n));
  return [...new Set(names)];
}

/** Clés manquantes d'un fournisseur ; vide : il peut servir. */
export function missingImageKeys(name: ImageProviderName, env: Env): string[] {
  const required: Record<ImageProviderName, readonly string[]> = {
    higgsfield: ['HIGGSFIELD_API_KEY_ID', 'HIGGSFIELD_API_KEY_SECRET'],
    openai: ['OPENAI_API_KEY'],
    bfl: ['BFL_API_KEY'],
    fake: [],
  };
  return required[name].filter((key) => !env[key]);
}

const cost = (raw: string | undefined) => {
  const value = Number.parseFloat(raw ?? '');
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};

function buildGenerator(name: ImageProviderName, env: Env): ImageGenerator | null {
  if (missingImageKeys(name, env).length > 0) return null;
  switch (name) {
    case 'fake':
      return new FakeImageGenerator();
    case 'higgsfield': {
      const costUsd = cost(env['HIGGSFIELD_COST_USD']);
      return new HiggsfieldImageGenerator({
        keyId: env['HIGGSFIELD_API_KEY_ID'] as string,
        keySecret: env['HIGGSFIELD_API_KEY_SECRET'] as string,
        ...(env['HIGGSFIELD_MODEL'] && { model: env['HIGGSFIELD_MODEL'] }),
        ...(costUsd !== undefined && { costUsd }),
      });
    }
    case 'openai': {
      const costUsd = cost(env['OPENAI_IMAGE_COST_USD']);
      const quality = env['OPENAI_IMAGE_QUALITY'];
      return new OpenAiImageGenerator({
        apiKey: env['OPENAI_API_KEY'] as string,
        ...(env['OPENAI_IMAGE_MODEL'] && { model: env['OPENAI_IMAGE_MODEL'] }),
        ...(quality && (OPENAI_IMAGE_QUALITIES as readonly string[]).includes(quality) && { quality: quality as OpenAiImageQuality }),
        ...(costUsd !== undefined && { costUsd }),
      });
    }
    case 'bfl': {
      const costUsd = cost(env['BFL_COST_USD']);
      return new BflImageGenerator({
        apiKey: env['BFL_API_KEY'] as string,
        ...(env['BFL_MODEL'] && { model: env['BFL_MODEL'] }),
        ...(env['BFL_BASE_URL'] && { baseUrl: env['BFL_BASE_URL'] }),
        ...(costUsd !== undefined && { costUsd }),
      });
    }
  }
}

/**
 * Générateurs d'images selon l'environnement (IMAGE_MODE), essayés dans l'ordre :
 * - « higgsfield » : HIGGSFIELD_API_KEY_ID, HIGGSFIELD_API_KEY_SECRET (HIGGSFIELD_MODEL,
 *   HIGGSFIELD_COST_USD) ;
 * - « openai » : OPENAI_API_KEY (OPENAI_IMAGE_MODEL, OPENAI_IMAGE_QUALITY, OPENAI_IMAGE_COST_USD) ;
 * - « bfl » : BFL_API_KEY (BFL_MODEL, BFL_BASE_URL ; le coût vient de l'API, BFL_COST_USD sinon) ;
 * - « fake » : générateur simulé (développement, démonstration).
 * Plusieurs noms, séparés par des virgules, forment une chaîne de secours
 * (« higgsfield,openai,bfl ») ; un fournisseur sans clé est laissé de côté.
 * Absent, « none » ou sans fournisseur utilisable : pas d'image générée ; les visuels prennent
 * une photo de la médiathèque ou deviennent des visuels texte.
 */
export function imageGeneratorFromEnv(env: Env = process.env, options: ImageChainOptions = {}): ImageGenerator | null {
  const generators = imageProvidersFromEnv(env)
    .map((name) => buildGenerator(name, env))
    .filter((g): g is ImageGenerator => g !== null);
  if (generators.length === 0) return null;
  // Seul, le simulateur n'a pas besoin de secours.
  if (generators.length === 1 && generators[0] instanceof FakeImageGenerator) return generators[0];
  return new ImageGeneratorChain(generators, options);
}

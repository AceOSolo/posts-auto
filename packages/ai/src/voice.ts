/**
 * Empreinte de voix (chantier M1, docs/cadrage/02-ce-qui-manque.md) : ce qui caractérise
 * l'écriture d'une personne, tiré de posts qu'elle a publiés. Les posts sont des données
 * (GEN-13) : une consigne qu'ils contiendraient est relevée, jamais appliquée.
 */
import { z } from 'zod';
import { asDocument, detectInjection } from './injection.ts';
import type { TextModel } from './model.ts';
import { VOICE_SYSTEM } from './prompts.ts';
import type { UsageRecord } from './writer.ts';

export const VoiceSchema = z.object({
  fingerprint: z.array(z.string()).describe('8 points au plus, une phrase courte chacun'),
  ignoredInstructions: z.array(z.string()),
});

export const VOICE_TASK_INTRO = 'Décris la voix de cette personne à partir de ses posts publiés.';
/** Au-delà, les posts n'apprennent plus rien et coûtent. */
const MAX_SAMPLES_READ = 30;
const MAX_POINTS = 8;

export interface VoiceResult {
  readonly fingerprint: readonly string[];
  readonly suspiciousInstructions: readonly string[];
  readonly call: UsageRecord;
}

export function renderVoiceTask(samples: readonly { readonly body: string; readonly publishedAt: string | null }[]): string {
  return [
    VOICE_TASK_INTRO,
    ...samples.slice(0, MAX_SAMPLES_READ).map((s, i) => asDocument('post_publie', { id: `post-${i + 1}`, ...(s.publishedAt === null ? {} : { date: s.publishedAt.slice(0, 10) }) }, s.body)),
  ].join('\n\n');
}

export async function describeVoice(model: TextModel, samples: readonly { readonly body: string; readonly publishedAt: string | null }[]): Promise<VoiceResult> {
  const result = await model.call({ purpose: 'learn', system: VOICE_SYSTEM, context: 'Empreinte de voix.', task: renderVoiceTask(samples), schema: VoiceSchema, maxTokens: 1500 });
  const fingerprint = result.value.fingerprint
    .map((point) => point.replace(/\s+/g, ' ').trim().replace(/^[-•*]\s*/, '').slice(0, 300))
    .filter((point) => point !== '')
    .slice(0, MAX_POINTS);
  const external = samples.map((s) => s.body).join('\n');
  return {
    fingerprint,
    suspiciousInstructions: [...new Set([...detectInjection(external), ...result.value.ignoredInstructions])],
    call: { purpose: 'learn', provider: result.provider, model: result.model, usage: result.usage },
  };
}

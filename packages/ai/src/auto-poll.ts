/**
 * M4 : sondage proposé d'office, au plus une fois par mois et par compte (le choix du post et
 * la fréquence sont décidés par la rédaction hebdomadaire). L'IA dit d'abord si le sujet s'y
 * prête : une annonce, un témoignage ou une actualité ne se transforment pas en sondage.
 */
import { z } from 'zod';
import { asDocument } from './injection.ts';
import type { TextModel } from './model.ts';
import { WRITER_SYSTEM } from './prompts.ts';
import type { UsageRecord } from './writer.ts';

export const AutoPollSchema = z.object({
  fits: z.boolean().describe('Vrai seulement si un sondage prolonge naturellement ce post'),
  question: z.string().describe('Question du sondage, vide si fits est faux'),
  options: z.array(z.string()).describe('2 à 4 réponses, vide si fits est faux'),
});

export const AUTO_POLL_TASK_START = 'Ce post se prolonge-t-il par un sondage LinkedIn';

export function renderAutoPollTask(body: string): string {
  return [
    `${AUTO_POLL_TASK_START} ? Réponds fits = vrai seulement si le lecteur a un avis ou une pratique à partager sur le sujet du post (une habitude, un choix, une préférence). Pour une annonce, un témoignage, un remerciement, une actualité ou un sujet sensible, réponds fits = faux, sans question ni réponses.`,
    'Si fits est vrai : une question de 140 caractères au plus, posée au lecteur, et 2 à 4 réponses courtes de 30 caractères au plus chacune, distinctes et sans emoji. La question porte sur le sujet du post et n’ajoute aucun fait absent du texte ; le texte du post reste celui qui accompagne le sondage.',
    asDocument('texte_actuel', { id: 'texte-actuel' }, body),
  ].join('\n\n');
}

export interface PollSuggestion {
  readonly question: string;
  readonly options: readonly string[];
}

export async function suggestPoll(model: TextModel, input: { readonly context: string; readonly body: string }): Promise<{ suggestion: PollSuggestion | null; call: UsageRecord }> {
  const result = await model.call({ purpose: 'rework', system: WRITER_SYSTEM, context: input.context, task: renderAutoPollTask(input.body), schema: AutoPollSchema, maxTokens: 1000 });
  const call: UsageRecord = { purpose: 'rework', provider: result.provider, model: result.model, usage: result.usage };
  const { fits, question, options } = result.value;
  return { suggestion: fits ? { question: question.trim(), options: options.map((o) => o.trim()) } : null, call };
}

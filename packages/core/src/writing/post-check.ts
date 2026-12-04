/**
 * Testeur de post LinkedIn, outil gratuit du site (chantier M16, docs/cadrage/02-ce-qui-manque.md).
 * Sans IA ni envoi au serveur : tout se calcule dans le navigateur.
 */
import { type AiTell, findAiTells } from './ai-tells.ts';
import { HOOK_MAX_CHARACTERS, LINKEDIN_MAX_CHARACTERS, characterCount } from './rules.ts';

/** Sur téléphone, LinkedIn montre environ trois lignes avant « … voir plus ». */
export const FOLD_LINES = 3;

export interface PostCheck {
  readonly characters: number;
  readonly tooLong: boolean;
  /** Ce que le lecteur voit avant « … voir plus » ; tout le texte s'il est court. */
  readonly visible: string;
  readonly folded: boolean;
  readonly hashtags: number;
  readonly tells: readonly AiTell[];
}

/** Coupe comme l'application mobile : au plus 3 lignes et environ 210 caractères, sans couper un mot. */
export function foldPost(text: string): { visible: string; folded: boolean } {
  const trimmed = text.trim();
  const lines = trimmed.split(/\r?\n/);
  let visible = lines.slice(0, FOLD_LINES).join('\n');
  if ([...visible].length > HOOK_MAX_CHARACTERS) {
    const chars = [...visible].slice(0, HOOK_MAX_CHARACTERS).join('');
    const space = chars.lastIndexOf(' ');
    visible = space > HOOK_MAX_CHARACTERS / 2 ? chars.slice(0, space) : chars;
  }
  visible = visible.trimEnd();
  return { visible, folded: visible.length < trimmed.length };
}

export function checkPost(text: string): PostCheck {
  const characters = characterCount(text.trim());
  const { visible, folded } = foldPost(text);
  return {
    characters,
    tooLong: characters > LINKEDIN_MAX_CHARACTERS,
    visible,
    folded,
    hashtags: (text.match(/(^|\s)#[\p{L}\p{N}_]+/gu) ?? []).length,
    tells: findAiTells(text),
  };
}

/** Différences mot à mot entre deux textes, pour montrer ce qui a changé. */
export type DiffPart = { readonly kind: 'same' | 'removed' | 'added'; readonly text: string };

/** Au-delà, comparer mot à mot coûterait trop cher : les deux textes sont montrés en entier. */
const MAX_TOKENS = 2500;

const tokens = (text: string): string[] => text.split(/(\s+)/).filter((token) => token !== '');

export function diffWords(before: string, after: string): DiffPart[] {
  if (before === after) return before === '' ? [] : [{ kind: 'same', text: before }];
  const a = tokens(before);
  const b = tokens(after);
  if (a.length > MAX_TOKENS || b.length > MAX_TOKENS) {
    return [
      { kind: 'removed', text: before },
      { kind: 'added', text: after },
    ];
  }
  // Plus longue sous-suite commune, calculée depuis la fin pour relire ensuite dans l'ordre.
  const width = b.length + 1;
  const table = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[i] === b[j] ? (table[(i + 1) * width + j + 1] as number) + 1 : Math.max(table[(i + 1) * width + j] as number, table[i * width + j + 1] as number);
    }
  }
  const parts: DiffPart[] = [];
  const push = (kind: DiffPart['kind'], text: string) => {
    const last = parts[parts.length - 1];
    if (last?.kind === kind) parts[parts.length - 1] = { kind, text: last.text + text };
    else parts.push({ kind, text });
  };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      push('same', a[i] as string);
      i += 1;
      j += 1;
    } else if (j < b.length && (i === a.length || (table[i * width + j + 1] as number) >= (table[(i + 1) * width + j] as number))) {
      push('added', b[j] as string);
      j += 1;
    } else {
      push('removed', a[i] as string);
      i += 1;
    }
  }
  return parts;
}

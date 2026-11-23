'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';

/**
 * Session expirée en plein formulaire : la saisie n'est pas perdue. Elle est notée dans le
 * navigateur à l'envoi ; si l'envoi aboutit sur la page de connexion, elle est marquée à rendre
 * et revient dans le champ après la reconnexion. Si le contenu a changé entre-temps, elle
 * n'écrase rien : elle est montrée à côté, à recopier.
 */
const KEY = 'rostra-saisie';
/** L'envoi qui mène à la page de connexion vient d'avoir lieu. */
const JUST_SENT_MS = 60_000;
/** Temps laissé pour ouvrir le lien reçu par e-mail. */
const KEEP_MS = 30 * 60_000;

interface SavedField {
  readonly name: string;
  readonly value: string;
  readonly original: string;
}
interface SavedDraft {
  readonly path: string;
  readonly at: number;
  readonly restore: boolean;
  readonly fields: readonly SavedField[];
}

function readDraft(): SavedDraft | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    return raw === null ? null : (JSON.parse(raw) as SavedDraft);
  } catch {
    return null;
  }
}

function writeDraft(draft: SavedDraft): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(draft));
  } catch {
    // Stockage indisponible (navigation privée) : le formulaire fonctionne sans.
  }
}

function clearDraft(): void {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    // Rien à faire.
  }
}

/** Adresse sans le message d'une action passée, comme l'adresse de retour. */
function normalized(path: string): string {
  const url = new URL(path, window.location.origin);
  url.searchParams.delete('message');
  return `${url.pathname}${url.search}`;
}

type TextField = HTMLTextAreaElement | HTMLInputElement;
const TEXT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'number']);

function isDraftField(element: Element): element is TextField {
  if (element instanceof HTMLTextAreaElement) return element.name !== '' && element.name !== 'confirmation';
  return element instanceof HTMLInputElement && element.name !== '' && element.name !== 'confirmation' && TEXT_TYPES.has(element.type) && element.autocomplete !== 'one-time-code';
}

/**
 * Texte d'origine du champ. Un champ contrôlé par React voit son `defaultValue` suivre la saisie :
 * il déclare donc sa version de départ dans `data-draft-original`.
 */
const originalOf = (field: TextField) => field.dataset['draftOriginal'] ?? field.defaultValue;

/** Vrai quand React a pris en main ce champ : avant, une valeur posée serait écrasée. */
const isHydrated = (field: TextField) => Object.keys(field).some((key) => key.startsWith('__reactProps$'));

/** Pose la valeur par le mutateur natif, pour que React voie un vrai changement de saisie. */
function setFieldValue(field: TextField, value: string): void {
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

/** À placer dans la mise en page des pages connectées. */
export function SessionDraftGuard() {
  const pathname = usePathname();
  const [restored, setRestored] = useState<{ readonly count: number; readonly conflicts: readonly string[] } | null>(null);

  useEffect(() => {
    const onSubmit = (event: Event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      const fields = [...form.querySelectorAll('textarea, input')].filter(isDraftField).filter((field) => field.value.trim() !== '' && field.value !== originalOf(field));
      if (fields.length === 0) return;
      writeDraft({ path: normalized(`${window.location.pathname}${window.location.search}`), at: Date.now(), restore: false, fields: fields.map((f) => ({ name: f.name, value: f.value, original: originalOf(f) })) });
    };
    document.addEventListener('submit', onSubmit, true);
    return () => document.removeEventListener('submit', onSubmit, true);
  }, []);

  useEffect(() => {
    const draft = readDraft();
    if (draft === null) return;
    const age = Date.now() - draft.at;
    if (!draft.restore) {
      // Envoi abouti depuis un moment : rien à rendre.
      if (age > JUST_SENT_MS) clearDraft();
      return;
    }
    if (age > KEEP_MS) {
      clearDraft();
      return;
    }
    if (draft.path !== normalized(`${window.location.pathname}${window.location.search}`)) return;
    const fieldFor = (name: string) => {
      const escaped = CSS.escape(name);
      return [...document.querySelectorAll(`textarea[name="${escaped}"], input[name="${escaped}"]`)].find(isDraftField);
    };
    let timer: number | undefined;
    let tries = 0;
    const restore = () => {
      // Le formulaire peut arriver juste après la mise en page : on lui laisse un instant.
      const waiting = draft.fields.some((saved) => {
        const field = fieldFor(saved.name);
        return field === undefined || !isHydrated(field);
      });
      if (waiting && tries < 12) {
        tries += 1;
        timer = window.setTimeout(restore, 150);
        return;
      }
      let count = 0;
      const conflicts: string[] = [];
      for (const saved of draft.fields) {
        const field = fieldFor(saved.name);
        if (field === undefined || originalOf(field) !== saved.original) {
          conflicts.push(saved.value);
          continue;
        }
        field.closest('details')?.setAttribute('open', '');
        setFieldValue(field, saved.value);
        count += 1;
      }
      clearDraft();
      setRestored({ count, conflicts });
    };
    restore();
    return () => window.clearTimeout(timer);
  }, [pathname]);

  if (restored === null) return null;
  return (
    <div className="flash success" role="status">
      {restored.count > 0 && <p>Votre saisie est revenue dans le formulaire. Relisez-la, puis enregistrez.</p>}
      {restored.conflicts.length > 0 && (
        <>
          <p>Ce contenu a changé pendant votre absence. Votre texte n’a rien remplacé, le voici pour le reprendre :</p>
          {restored.conflicts.map((text) => (
            <textarea key={text} readOnly rows={4} value={text} aria-label="Votre texte" />
          ))}
        </>
      )}
      <button type="button" className="link" onClick={() => setRestored(null)}>
        Fermer
      </button>
    </div>
  );
}

/** Sur la page de connexion, après une session expirée : la saisie qui vient d'être envoyée est à rendre. */
export function SessionDraftKeeper({ back }: { readonly back: string | null }) {
  useEffect(() => {
    const draft = readDraft();
    if (draft === null || draft.restore) return;
    // Sans adresse de retour, la connexion ramène à l'accueil.
    if (Date.now() - draft.at > JUST_SENT_MS || draft.path !== normalized(back ?? '/')) {
      clearDraft();
      return;
    }
    writeDraft({ ...draft, restore: true });
  }, [back]);
  return null;
}

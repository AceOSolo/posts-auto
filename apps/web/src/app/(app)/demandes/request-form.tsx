'use client';

/**
 * Formulaire de demande de post (IDE-03), avec pré-remplissage par l'IA (IDE-04).
 *
 * Le formulaire fonctionne sans JavaScript ; le bouton « Pré-remplir avec l'IA » n'apparaît
 * qu'une fois la page active. Les champs remplis par l'IA sont marqués « pré-rempli » : la
 * personne les vérifie avant d'envoyer, rien n'est envoyé à sa place.
 */
import { type FormEvent, type ReactNode, useActionState, useEffect, useRef, useState, useTransition } from 'react';
import { DictationButton } from '../../../components/dictation-button.tsx';
import { SubmitButton } from '../../../components/submit-button.tsx';
import { MAX_VIDEO_UPLOAD_BYTES, photosProblem } from '../../../components/upload-limits.ts';
import type { PrefillResult } from './actions.ts';
import { EMPTY_REQUEST_STATE, type RequestFormState } from './request-form-state.ts';

const MAX_PHOTOS = 9;

interface Props {
  /** M4 : adresse d'envoi d'une demande avec vidéo, trop lourde pour l'action serveur. */
  readonly videoEndpoint: string;
  readonly accounts: readonly { readonly id: string; readonly name: string }[];
  readonly action: (state: RequestFormState, form: FormData) => Promise<RequestFormState>;
  readonly interpret: (rawText: string) => Promise<PrefillResult>;
  /** Jeton d'envoi, rendu par le serveur : un double clic ne crée qu'une demande. */
  readonly token: ReactNode;
}

function Prefilled({ on }: { on: boolean }) {
  return on ? <span className="badge prefilled">pré-rempli</span> : null;
}

export function RequestForm({ videoEndpoint, accounts, action, interpret, token }: Props) {
  const form = useRef<HTMLFormElement>(null);
  const [state, formAction] = useActionState(action, EMPTY_REQUEST_STATE);
  const saved = state.values;
  const [active, setActive] = useState(false);
  const [pending, startTransition] = useTransition();
  const [filled, setFilled] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string; toSpecify: readonly string[] } | null>(null);
  const [photoProblem, setPhotoProblem] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  useEffect(() => setActive(true), []);

  /**
   * Trop de photos ou trop lourdes : on le dit avant l'envoi, et la saisie reste en place.
   * M4 : avec une vidéo, la demande part par la route d'envoi, qui accepte 200 Mo.
   */
  const checkPhotos = (event: FormEvent<HTMLFormElement>) => {
    const element = event.currentTarget;
    const photos = [...((element.elements.namedItem('photos') as HTMLInputElement).files ?? [])];
    const video = (element.elements.namedItem('video') as HTMLInputElement | null)?.files?.[0];
    let problem = photosProblem(photos, { maxFiles: MAX_PHOTOS, checkTotal: true });
    if (problem === null && video !== undefined) {
      if (photos.length > 0) problem = 'Joignez soit des photos, soit une vidéo : LinkedIn publie l’un ou l’autre.';
      else if (video.size > MAX_VIDEO_UPLOAD_BYTES) problem = `« ${video.name} » pèse ${Math.ceil(video.size / (1024 * 1024))} Mo : 200 Mo au plus.`;
    }
    setPhotoProblem(problem);
    if (problem !== null || video === undefined) {
      if (problem !== null) event.preventDefault();
      return;
    }
    event.preventDefault();
    setUploading(true);
    void (async () => {
      try {
        const response = await fetch(videoEndpoint, { method: 'POST', body: new FormData(element) });
        const result = (await response.json().catch(() => null)) as { ok: boolean; href?: string; message?: string } | null;
        if (result?.ok === true && result.href !== undefined) {
          window.location.assign(result.href);
          return;
        }
        setPhotoProblem(result?.message ?? 'La demande n’a pas pu être envoyée : vérifiez-la, puis réessayez.');
      } catch {
        setPhotoProblem('La connexion a été coupée pendant l’envoi de la vidéo : réessayez.');
      }
      setUploading(false);
    })();
  };

  /** Saisir une date, ou la recevoir de l'IA, choisit « À une date précise ». */
  const chooseWhen = (value: 'creneau' | 'vite' | 'date') => {
    const radio = form.current?.querySelector<HTMLInputElement>(`input[name="quand"][value="${value}"]`);
    if (radio) radio.checked = true;
  };

  const prefill = () => {
    const element = form.current;
    if (element === null) return;
    const text = (element.elements.namedItem('demande') as HTMLTextAreaElement).value;
    startTransition(async () => {
      const result = await interpret(text);
      if (!result.ok) {
        setNotice({ tone: 'error', text: result.message, toSpecify: [] });
        return;
      }
      const done = new Set<string>();
      if (result.accountIds.length > 0) {
        element.querySelectorAll<HTMLInputElement>('input[name="comptes"]').forEach((box) => {
          box.checked = result.accountIds.includes(box.value);
        });
        done.add('comptes');
      }
      if (result.wishedDate !== null) {
        (element.elements.namedItem('date') as HTMLInputElement).value = result.wishedDate;
        chooseWhen('date');
        done.add('date');
      }
      if (result.wishedTime !== null) {
        (element.elements.namedItem('heure') as HTMLInputElement).value = result.wishedTime;
        done.add('heure');
      }
      if (result.links.length > 0) {
        const field = element.elements.namedItem('liens') as HTMLTextAreaElement;
        const lines = new Set([...field.value.split('\n').map((l) => l.trim()).filter(Boolean), ...result.links]);
        field.value = [...lines].join('\n');
        done.add('liens');
      }
      setFilled(done);
      setNotice({
        tone: 'success',
        text:
          (done.size > 0 ? `Sujet compris : « ${result.title} ». Vérifiez les champs marqués « pré-rempli » avant d’envoyer.` : 'L’IA n’a trouvé ni compte, ni date, ni lien dans la demande.') +
          (result.suspicious ? ' La demande contenait une consigne adressée à l’IA : elle a été ignorée.' : ''),
        toSpecify: result.toSpecify,
      });
    });
  };

  return (
    <form
      ref={form}
      action={formAction}
      onSubmit={checkPhotos}
      onReset={(event) => {
        // Demande refusée : tout ce qui a été saisi reste en place, photos comprises.
        if (state.message !== null) event.preventDefault();
      }}
      className="stack"
    >
      {token}
      {state.message !== null && (
        <p className="flash error" role="alert">
          {state.message}
        </p>
      )}
      <label htmlFor="demande">Ce que vous voulez dire</label>
      <textarea id="demande" name="demande" rows={5} required maxLength={5000} aria-describedby="demande-aide" defaultValue={saved?.demande} />
      <DictationButton targetId="demande" />
      <p id="demande-aide" className="hint">
        Les faits, les chiffres, les noms : l’IA marquera [À COMPLÉTER] ce qui manque.
      </p>
      {active && (
        <button type="button" onClick={prefill} disabled={pending}>
          {pending ? 'Lecture de la demande…' : 'Pré-remplir avec l’IA'}
        </button>
      )}
      <div aria-live="polite">
        {notice && (
          <div className={`flash ${notice.tone}`}>
            <p>{notice.text}</p>
            {notice.toSpecify.length > 0 && (
              <>
                <p>À préciser dans la demande :</p>
                <ul>
                  {notice.toSpecify.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
      </div>
      <fieldset>
        <legend>
          Comptes <Prefilled on={filled.has('comptes')} />
        </legend>
        {accounts.map((a) => (
          <label key={a.id} className="check">
            {/* Un seul compte : il est déjà choisi. */}
            <input type="checkbox" name="comptes" value={a.id} defaultChecked={saved !== null ? saved.comptes.includes(a.id) : accounts.length === 1} /> {a.name}
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>Quand publier ?</legend>
        <label className="check">
          <input type="radio" name="quand" value="creneau" defaultChecked={(saved?.quand ?? (saved?.date ? 'date' : 'creneau')) === 'creneau'} /> Au prochain créneau libre
        </label>
        <label className="check">
          <input type="radio" name="quand" value="vite" defaultChecked={saved?.quand === 'vite'} aria-describedby="vite-aide" /> Dès que possible
        </label>
        <p id="vite-aide" className="hint">
          Le post est rédigé dans les minutes qui viennent, et part dès que vous l’avez validé.
        </p>
        <label className="check">
          <input type="radio" name="quand" value="date" defaultChecked={(saved?.quand ?? (saved?.date ? 'date' : 'creneau')) === 'date'} /> À une date précise
        </label>
        <div className="inline-fields">
          <div>
            <label htmlFor="date">
              Date <Prefilled on={filled.has('date')} />
            </label>
            <input id="date" name="date" type="date" defaultValue={saved?.date} onChange={() => chooseWhen('date')} />
          </div>
          <div>
            <label htmlFor="heure">
              Heure <Prefilled on={filled.has('heure')} />
            </label>
            <input id="heure" name="heure" type="time" step={300} defaultValue={saved?.heure} onChange={() => chooseWhen('date')} />
          </div>
        </div>
        <p className="hint">Si le créneau voulu est pris, le post prend le plus proche après.</p>
      </fieldset>
      <label htmlFor="liens">
        Liens (un par ligne) <Prefilled on={filled.has('liens')} />
      </label>
      <textarea id="liens" name="liens" rows={2} defaultValue={saved?.liens} />
      <label htmlFor="photos">Photos (9 au plus ; la première est le visuel principal)</label>
      <input id="photos" name="photos" type="file" accept="image/jpeg,image/png,image/gif" multiple onChange={() => setPhotoProblem(null)} />
      <label htmlFor="video">Ou une vidéo (MP4, 200 Mo au plus)</label>
      <input id="video" name="video" type="file" accept="video/mp4" aria-describedby="video-aide" onChange={() => setPhotoProblem(null)} />
      <p id="video-aide" className="hint">
        La vidéo part avec le post, à la place des photos et du visuel.
      </p>
      {photoProblem !== null && (
        <p className="flash error" role="alert">
          {photoProblem}
        </p>
      )}
      {uploading ? (
        <p role="status">
          <button type="button" className="primary" disabled aria-busy="true">
            Envoi de la vidéo…
          </button>
        </p>
      ) : (
        <SubmitButton className="primary" pendingLabel="Envoi de la demande…">
          Envoyer la demande
        </SubmitButton>
      )}
    </form>
  );
}

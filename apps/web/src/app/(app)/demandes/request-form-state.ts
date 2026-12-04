/** Ce que la personne a saisi : rendu tel quel quand la demande n'a pas pu partir. */
export interface RequestFormValues {
  readonly demande: string;
  readonly comptes: readonly string[];
  /** « creneau », « vite » ou « date » (Quand publier ?). */
  readonly quand?: string;
  readonly date: string;
  readonly heure: string;
  readonly liens: string;
}

/** État du formulaire de demande : une erreur ne fait jamais perdre la saisie (W2-03). */
export interface RequestFormState {
  readonly message: string | null;
  readonly values: RequestFormValues | null;
}

export const EMPTY_REQUEST_STATE: RequestFormState = { message: null, values: null };

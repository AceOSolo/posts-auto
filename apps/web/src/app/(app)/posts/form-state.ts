/** État renvoyé par une action de formulaire du post quand rien n'a été enregistré. */
export interface PostFormState {
  /** Pourquoi rien n'a été enregistré ; la saisie reste dans le formulaire. */
  readonly message: string | null;
  /** Le post a changé depuis l'affichage du formulaire de texte. */
  readonly conflict: TextConflict | null;
  /** Le texte saisi, pour le rendre même sans JavaScript. */
  readonly value: string | null;
}

export interface TextConflict {
  /** Empreinte de la version actuelle : l'enregistrer ensuite est un choix explicite. */
  readonly stamp: string;
  /** Le texte actuellement enregistré. */
  readonly current: string;
  /** Le texte n'a pas bougé : ce sont les photos ou le commentaire qui ont changé. */
  readonly sameText: boolean;
  readonly changedBy: string | null;
}

export const EMPTY_FORM_STATE: PostFormState = { message: null, conflict: null, value: null };

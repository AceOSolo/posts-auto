'use client';

import { type ReactNode, useActionState } from 'react';
import { EMPTY_FORM_STATE, type PostFormState } from '../app/(app)/posts/form-state.ts';

/**
 * Formulaire d'un post : si l'action refuse (post changé entre-temps, valeur invalide), le motif
 * s'affiche et la saisie reste en place. React vide un formulaire après son action : ici, ce
 * retour à zéro n'a lieu que lorsque l'action a réussi.
 */
export function GuardedForm({
  action,
  className,
  children,
}: {
  readonly action: (state: PostFormState, form: FormData) => Promise<PostFormState>;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  const [state, formAction] = useActionState(action, EMPTY_FORM_STATE);
  return (
    <form
      action={formAction}
      className={className}
      onReset={(event) => {
        if (state.message !== null) event.preventDefault();
      }}
    >
      {state.message !== null && (
        <p className="flash error" role="alert">
          {state.message}
        </p>
      )}
      {children}
    </form>
  );
}

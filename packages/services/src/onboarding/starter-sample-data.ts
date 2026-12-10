/**
 * Lecture des posts d'exemple enregistrés sur l'espace (`workspaces.sample_posts`).
 * Sans dépendance : la facturation (relances d'essai) la lit sans charger la rédaction.
 */
export interface StarterSample {
  readonly body: string;
  readonly summary: string;
}

export function parseStarterSamples(value: unknown): StarterSample[] | null {
  if (!Array.isArray(value)) return null;
  const posts = value.filter((p): p is StarterSample => typeof p === 'object' && p !== null && typeof (p as StarterSample).body === 'string' && typeof (p as StarterSample).summary === 'string');
  return posts.length > 0 ? posts : null;
}

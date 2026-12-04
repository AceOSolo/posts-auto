/** Textes de l'alerte « fournisseur d'images mis de côté », pour l'application et l'e-mail. */

const PROVIDER_NAMES: Readonly<Record<string, string>> = { higgsfield: 'Higgsfield', openai: 'OpenAI', bfl: 'Black Forest Labs' };

const text = (value: unknown) => (typeof value === 'string' ? value : '');

export function imageProviderName(provider: unknown): string {
  const key = text(provider);
  return PROVIDER_NAMES[key] ?? (key || 'Un fournisseur');
}

export function imageIncidentTitle(payload: Record<string, unknown>): string {
  const name = imageProviderName(payload['provider']);
  switch (payload['reason']) {
    case 'balance':
      return `Images : solde ${name} épuisé, rechargez-le`;
    case 'auth':
      return `Images : clé ${name} refusée`;
    default:
      return `Images : ${name} en panne, mis de côté`;
  }
}

export function imageIncidentLines(payload: Record<string, unknown>): string[] {
  const name = imageProviderName(payload['provider']);
  const action =
    payload['reason'] === 'balance'
      ? `Rechargez le solde du compte API ${name} dans sa console (et activez le rechargement automatique).`
      : payload['reason'] === 'auth'
        ? `Vérifiez la clé ${name} dans la configuration du serveur.`
        : `${name} échoue à répétition. Il sera de nouveau essayé automatiquement.`;
  const detail = text(payload['message']);
  return [
    action,
    'En attendant, les images sont demandées au fournisseur suivant de la chaîne. S’il n’y en a plus, les visuels sortent sans photo : rien ne bloque les clients.',
    ...(detail ? [`Erreur relevée : ${detail}`] : []),
  ];
}

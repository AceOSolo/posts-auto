/**
 * Garde de mise en production : un serveur public ne démarre jamais avec un service simulé
 * ou sans une clé indispensable. Sinon, un client pourrait s'abonner sans payer, voir un post
 * « publié » qui n'existe pas, ou ne jamais recevoir son lien de connexion.
 *
 * Un build lancé sur la machine (localhost : tests, intégration continue) n'est pas concerné.
 * Le paiement n'est pas obligatoire au démarrage : sans Stripe, les formules restent
 * « Bientôt disponible », ce qui permet un pilote avant l'ouverture commerciale.
 */
import { type Kysely, sql } from 'kysely';

type Env = Readonly<Record<string, string | undefined>>;

const SIMULATED_MODES = ['LINKEDIN_MODE', 'AI_MODE', 'IMAGE_MODE', 'BILLING_MODE', 'SSO_MODE', 'CANVA_MODE'] as const;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface ProductionConfigReport {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

const filled = (env: Env, key: string) => (env[key] ?? '').trim() !== '';

/**
 * Vrai pour un serveur en production joignable ailleurs que sur la machine elle-même.
 * `NODE_ENV=development` est un choix explicite ; un `NODE_ENV` oublié sur une adresse
 * publique ne désactive pas la garde.
 */
export function isPublicDeployment(env: Env): boolean {
  if (env['NODE_ENV'] !== 'production' && (env['NODE_ENV'] !== undefined || !filled(env, 'APP_URL'))) return false;
  if (!filled(env, 'APP_URL')) return true;
  try {
    return !LOCAL_HOSTS.has(new URL(env['APP_URL'] as string).hostname);
  } catch {
    return true;
  }
}

/** Texte simulé et vrai LinkedIn : la seule combinaison qui publierait une démonstration chez un client. */
const SIMULATED_TEXT_ON_REAL_LINKEDIN = 'AI_MODE=fake avec un vrai LinkedIn : un texte de démonstration serait publié';

function simulatedTextCanBePublished(env: Env): boolean {
  return env['AI_MODE'] === 'fake' && env['LINKEDIN_MODE'] !== 'fake' && filled(env, 'LINKEDIN_CLIENT_ID');
}

/** Fournisseurs d'images listés dans IMAGE_MODE (même lecture que @posts-auto/visuals, sans charger le rendu). */
function imageModeNames(env: Env): string[] {
  return [
    ...new Set(
      (env['IMAGE_MODE'] ?? '')
        .split(',')
        .map((n) => n.trim().toLowerCase())
        .filter((n) => n !== ''),
    ),
  ];
}

const IMAGE_PROVIDER_KEYS: Readonly<Record<string, { readonly label: string; readonly keys: readonly string[]; readonly cost: string | null }>> = {
  higgsfield: { label: 'Higgsfield', keys: ['HIGGSFIELD_API_KEY_ID', 'HIGGSFIELD_API_KEY_SECRET'], cost: 'HIGGSFIELD_COST_USD' },
  openai: { label: 'OpenAI', keys: ['OPENAI_API_KEY'], cost: 'OPENAI_IMAGE_COST_USD' },
  // Black Forest Labs donne le coût de chaque image dans sa réponse.
  bfl: { label: 'Black Forest Labs', keys: ['BFL_API_KEY'], cost: null },
};

/**
 * Images : sans fournisseur utilisable, aucune image n'est générée ; un fournisseur sans clé est
 * laissé de côté ; un seul fournisseur n'a pas de secours ; un coût absent fausse les marges.
 */
function checkImageProviders(env: Env, errors: string[], warnings: string[]): void {
  const listed = imageModeNames(env).filter((n) => n in IMAGE_PROVIDER_KEYS);
  if (listed.length === 0) return;
  const usable = listed.filter((n) => (IMAGE_PROVIDER_KEYS[n]?.keys ?? []).every((key) => filled(env, key)));
  for (const name of listed) {
    const provider = IMAGE_PROVIDER_KEYS[name] as (typeof IMAGE_PROVIDER_KEYS)[string];
    const missing = provider.keys.filter((key) => !filled(env, key));
    if (usable.length === 0) for (const key of missing) errors.push(`${key} manquante : aucune image ne peut être générée`);
    else if (missing.length > 0) warnings.push(`${provider.label} listé dans IMAGE_MODE sans ${missing.join(' ni ')} : laissé de côté`);
    else if (provider.cost !== null && !(Number.parseFloat(env[provider.cost] ?? '') > 0))
      warnings.push(`${provider.cost} absent : le coût des images ${provider.label} serait compté à zéro dans le suivi des marges`);
  }
  if (usable.length === 1) warnings.push(`Un seul fournisseur d’images (${IMAGE_PROVIDER_KEYS[usable[0] as string]?.label}) : pas de secours s’il tombe ou si son solde est vide`);
}

export function checkProductionConfig(env: Env): ProductionConfigReport {
  if (!isPublicDeployment(env)) return { errors: simulatedTextCanBePublished(env) ? [SIMULATED_TEXT_ON_REAL_LINKEDIN] : [], warnings: [] };
  const errors: string[] = [];
  const warnings: string[] = [];
  const require = (key: string, effect: string) => {
    if (!filled(env, key)) errors.push(`${key} manquante : ${effect}`);
  };

  if (!filled(env, 'APP_URL')) errors.push('APP_URL manquante : les liens envoyés par e-mail seraient faux');
  else {
    let protocol = '';
    try {
      protocol = new URL(env['APP_URL'] as string).protocol;
    } catch {
      errors.push('APP_URL invalide');
    }
    if (protocol !== '' && protocol !== 'https:') errors.push('APP_URL doit commencer par https://');
  }

  for (const key of SIMULATED_MODES) {
    const fake = key === 'IMAGE_MODE' ? imageModeNames(env).includes('fake') : env[key] === 'fake';
    if (fake) errors.push(`${key}=fake interdit en production : ce service serait simulé pour de vrais clients`);
  }

  require('TOKEN_ENCRYPTION_KEY_ID', 'les jetons LinkedIn ne peuvent pas être chiffrés');
  if (!/^[^:,\s]+:\S+/.test((env['TOKEN_ENCRYPTION_KEYS'] ?? '').trim())) errors.push('TOKEN_ENCRYPTION_KEYS manquante ou incomplète : les jetons LinkedIn ne peuvent pas être chiffrés');

  require('LINKEDIN_CLIENT_ID', 'aucun compte LinkedIn ne peut se connecter');
  require('LINKEDIN_CLIENT_SECRET', 'aucun compte LinkedIn ne peut se connecter');

  if (env['AI_MODE'] !== 'fake' && env['AI_MODE'] !== 'anthropic') errors.push('AI_MODE doit valoir « anthropic » : sans cela, la rédaction est à l’arrêt');
  require('ANTHROPIC_API_KEY', 'la rédaction est à l’arrêt');

  require('BREVO_API_KEY', 'aucun e-mail ne part, liens de connexion compris');
  require('MAIL_FROM', 'aucun e-mail ne part, liens de connexion compris');

  checkImageProviders(env, errors, warnings);

  if (!filled(env, 'STRIPE_SECRET_KEY')) warnings.push('Stripe non configuré : les formules restent indisponibles à la souscription');
  else {
    require('STRIPE_WEBHOOK_SECRET', 'un paiement encaissé n’activerait pas l’abonnement');
    if (env['STRIPE_SECRET_KEY']?.startsWith('sk_test_')) warnings.push('Clé Stripe de test : aucun paiement réel n’est encaissé');
  }
  if (!filled(env, 'SUPPORT_EMAIL')) warnings.push('SUPPORT_EMAIL absente : les signalements de contenu ne sont pas reçus');

  return { errors, warnings };
}

/** Connexion à la base avec un compte qui contournerait le cloisonnement des clients. */
export class UnsafeDatabaseRoleError extends Error {
  override readonly name = 'UnsafeDatabaseRoleError';
}

/**
 * En production, l'application se connecte avec un compte sans privilège : une requête qui
 * oublierait `asUser` ou `asSystem` échoue au lieu de lire les données de tous les clients.
 */
export async function assertLeastPrivilegeDatabase(db: Kysely<any>, env: Env): Promise<void> { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!isPublicDeployment(env)) return;
  const { rows } = await sql<{ privileged: boolean }>`select (rolsuper or rolbypassrls) as privileged from pg_roles where rolname = session_user`.execute(db);
  if (rows[0]?.privileged !== false) {
    throw new UnsafeDatabaseRoleError('Démarrage refusé : DATABASE_URL utilise un compte superutilisateur. Utiliser le compte applicatif (APP_DB_USER), voir docs/deploiement.md.');
  }
}

/** À appeler au démarrage du web et des tâches de fond : lève une erreur si la configuration est dangereuse. */
export function assertProductionConfig(env: Env, warn: (message: string) => void = (message) => console.warn(JSON.stringify({ level: 'warn', event: 'configuration', message }))): void {
  const { errors, warnings } = checkProductionConfig(env);
  for (const message of warnings) warn(message);
  if (errors.length > 0) throw new Error(`Démarrage refusé, configuration de production incomplète :\n- ${errors.join('\n- ')}`);
}

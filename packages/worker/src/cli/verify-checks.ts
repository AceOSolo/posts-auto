/**
 * Contrôles en lecture seule de verifier-integrations : séparés du script pour être testés
 * sans réseau. Chacun renvoie une précision en cas de succès et lève une erreur sinon.
 */
export type GetJson = (url: string, headers: Record<string, string>) => Promise<{ status: number; body: Record<string, unknown> }>;

/** Expéditeur Brevo : déclaré et actif, ou adresse d'un domaine authentifié. */
export async function checkBrevoSender(getJson: GetJson, apiKey: string, mailFrom: string): Promise<string> {
  const headers = { 'api-key': apiKey, accept: 'application/json' };
  const account = await getJson('https://api.brevo.com/v3/account', headers);
  if (account.status !== 200) throw new Error(`clé refusée (HTTP ${account.status})`);
  const company = String(account.body['companyName'] ?? 'compte Brevo');
  const senders = await getJson('https://api.brevo.com/v3/senders', headers);
  const list = (senders.body['senders'] as { email?: string; active?: boolean }[] | undefined) ?? [];
  const sender = list.find((s) => s.email?.toLowerCase() === mailFrom.toLowerCase());
  if (sender?.active === true) return company;
  const domain = mailFrom.split('@')[1]?.toLowerCase() ?? '';
  const domains = await getJson('https://api.brevo.com/v3/senders/domains', headers);
  const known = ((domains.body['domains'] as { domain_name?: string; authenticated?: boolean; verified?: boolean }[] | undefined) ?? []).find((d) => d.domain_name?.toLowerCase() === domain);
  if (known?.authenticated === true) return `${company}, domaine ${domain} authentifié`;
  if (sender !== undefined) throw new Error(`${mailFrom} n’est pas encore validé chez Brevo, et le domaine ${domain} n’est pas authentifié`);
  throw new Error(`${mailFrom} n’est pas un expéditeur déclaré chez Brevo, et le domaine ${domain} n’est pas authentifié`);
}

/** Clé Stripe : une clé de test n'encaisse rien et n'est admise qu'en recette. */
export function stripeKeyIssue(key: string, rehearsal: boolean): string | null {
  if (key.startsWith('sk_live_') || key.startsWith('rk_live_')) return null;
  if (key.startsWith('sk_test_') || key.startsWith('rk_test_')) return rehearsal ? null : 'clé de test : aucun paiement réel ne serait encaissé (accepté seulement avec --recette)';
  return 'format de clé inconnu';
}

/** Stripe Tax actif : sans lui, la TVA n'est pas calculée sur les abonnements. */
export async function checkStripeTax(getJson: GetJson, headers: Record<string, string>): Promise<string> {
  const settings = await getJson('https://api.stripe.com/v1/tax/settings', headers);
  if (settings.status !== 200) throw new Error(`réglages illisibles (HTTP ${settings.status})`);
  if (settings.body['status'] !== 'active') throw new Error('Stripe Tax n’est pas actif : renseigner le siège et l’immatriculation TVA');
  return 'actif';
}

/** Portail client : nécessaire au bouton « Gérer mon abonnement ». */
export async function checkStripePortal(getJson: GetJson, headers: Record<string, string>): Promise<string> {
  const portal = await getJson('https://api.stripe.com/v1/billing_portal/configurations?active=true&limit=1', headers);
  if (portal.status !== 200) throw new Error(`configuration illisible (HTTP ${portal.status})`);
  if (((portal.body['data'] as unknown[] | undefined) ?? []).length === 0) throw new Error('aucun portail client enregistré dans Stripe');
  return 'enregistré';
}

/**
 * Clé Higgsfield : la lecture d'une demande inexistante ne coûte aucun crédit. Une clé refusée
 * répond 401 ou 403, une clé valable 404 ou 400.
 */
export async function checkHiggsfieldKey(getJson: GetJson, keyId: string, keySecret: string): Promise<string> {
  const { status } = await getJson('https://api.higgsfield.ai/requests/00000000-0000-4000-8000-000000000000/status', { Authorization: `Key ${keyId}:${keySecret}`, accept: 'application/json' });
  if (status === 401 || status === 403) throw new Error(`clé refusée (HTTP ${status})`);
  if (status >= 500) throw new Error(`service indisponible (HTTP ${status})`);
  return 'clé acceptée';
}

/** Coût d'une image non renseigné : chaque image serait comptée à 0 dans le suivi des marges. */
export function imageCostIssue(key: string, raw: string | undefined): string | null {
  return Number.parseFloat(raw ?? '') > 0 ? null : `${key} absent : chaque image serait comptée à 0 dans le suivi des marges`;
}

export const higgsfieldCostIssue = (raw: string | undefined) => imageCostIssue('HIGGSFIELD_COST_USD', raw);

/**
 * Clé OpenAI : la liste des modèles ne génère rien. Le modèle d'images réglé doit y figurer
 * (absent : arrêté, ou organisation pas encore vérifiée pour les modèles d'images).
 */
export async function checkOpenAiImages(getJson: GetJson, apiKey: string, model: string): Promise<string> {
  const { status, body } = await getJson('https://api.openai.com/v1/models', { Authorization: `Bearer ${apiKey}`, accept: 'application/json' });
  if (status === 401 || status === 403) throw new Error(`clé refusée (HTTP ${status})`);
  if (status !== 200) throw new Error(`service indisponible (HTTP ${status})`);
  const found = ((body['data'] as { id?: unknown; shutdown_date?: unknown }[] | undefined) ?? []).find((m) => m.id === model);
  if (found === undefined) throw new Error(`modèle ${model} absent du compte : arrêté, ou organisation à vérifier chez OpenAI`);
  const shutdown = found.shutdown_date;
  if (typeof shutdown === 'number' || typeof shutdown === 'string') {
    const date = new Date(typeof shutdown === 'number' ? shutdown * 1000 : shutdown);
    if (!Number.isNaN(date.getTime())) return `clé acceptée, ${model} (arrêt annoncé le ${date.toISOString().slice(0, 10)} : changer de modèle avant)`;
  }
  return `clé acceptée, ${model}`;
}

/** Black Forest Labs : solde du compte (1 crédit = 0,01 $) ; vide, aucune image ne part. */
export async function checkBflCredits(getJson: GetJson, apiKey: string, baseUrl: string): Promise<string> {
  const { status, body } = await getJson(`${baseUrl.replace(/\/$/, '')}/v1/credits`, { 'x-key': apiKey, accept: 'application/json' });
  if (status === 401 || status === 403) throw new Error(`clé refusée (HTTP ${status})`);
  if (status !== 200) throw new Error(`service indisponible (HTTP ${status})`);
  const credits = Number(body['credits']);
  if (!Number.isFinite(credits)) throw new Error('solde illisible');
  const usd = `${credits} crédits, soit ${(credits * 0.01).toFixed(2)} $`;
  if (credits <= 0) throw new Error(`solde vide (${usd}) : le recharger`);
  return `solde : ${usd}`;
}

/**
 * Connexions enregistrées sans les permissions attendues. Une liste vide veut dire que LinkedIn
 * ne l'a pas renvoyée : elle n'est pas comptée, le jeton peut très bien fonctionner.
 */
export function missingScopeCount(tokens: readonly { readonly scopes: readonly string[] }[], expected: readonly string[]): number {
  return tokens.filter((token) => token.scopes.length > 0 && expected.some((scope) => !token.scopes.includes(scope))).length;
}

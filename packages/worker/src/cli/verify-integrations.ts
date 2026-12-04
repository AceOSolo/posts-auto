/**
 * Recette des services externes en production : npm run verifier-integrations -w @posts-auto/worker
 * (dans l'image : « verifier-integrations »). Lecture seule : rien n'est publié, envoyé ni
 * facturé. Chaque ligne : ✔ en ordre, ✘ à corriger, – non configuré (facultatif ou simulé).
 * Code de sortie 1 si une vérification échoue. Voir docs/recette-integrations.md.
 *
 * « --recette » : accepte une clé Stripe de test, pour les essais avant le passage aux clés
 * live. Sans cette option, une clé de test est une erreur : la vente serait impossible.
 */
import { verifyAnthropicModel } from '@posts-auto/ai';
import { DEFAULT_DATABASE_URL, asSystem, createDatabase } from '@posts-auto/db';
import { PAGE_SCOPES, PROFILE_SCOPES, connectionScopes } from '@posts-auto/linkedin';
import { STRIPE_API_VERSION, checkProductionConfig, stripePriceProblem } from '@posts-auto/services';
import { sql } from 'kysely';
import { TokenCipher } from '../secrets/token-cipher.ts';
import { BFL_BASE_URL, HIGGSFIELD_DEFAULT_MODEL, OPENAI_DEFAULT_IMAGE_MODEL, imageProvidersFromEnv, missingImageKeys } from '@posts-auto/visuals';
import { checkBflCredits, checkBrevoSender, checkHiggsfieldKey, checkOpenAiImages, checkStripePortal, checkStripeTax, imageCostIssue, missingScopeCount, stripeKeyIssue } from './verify-checks.ts';

type Outcome = { readonly status: 'ok' | 'ko' | 'skip'; readonly label: string; readonly detail?: string };
const env = process.env;
const results: Outcome[] = [];
const ok = (label: string, detail?: string) => results.push({ status: 'ok', label, ...(detail && { detail }) });
const ko = (label: string, detail: string) => results.push({ status: 'ko', label, detail });
const skip = (label: string, detail: string) => results.push({ status: 'skip', label, detail });

async function check(label: string, run: () => Promise<string | undefined | void>): Promise<void> {
  try {
    const detail = await run();
    ok(label, detail ?? undefined);
  } catch (error) {
    ko(label, error instanceof Error ? error.message : String(error));
  }
}

async function getJson(url: string, headers: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
}

const appUrl = (env['APP_URL'] ?? '').replace(/\/$/, '');
const rehearsal = process.argv.includes('--recette');
const db = createDatabase(env['DATABASE_URL'] ?? DEFAULT_DATABASE_URL, { maxConnections: 1 });

try {
  // --- Garde de production : service simulé, clé manquante ou clé de test ---
  const production = checkProductionConfig(env);
  for (const error of production.errors) ko('Configuration de production', error);
  for (const warning of production.warnings) skip('Configuration de production', warning);

  // --- Application ---
  if (!appUrl.startsWith('https://')) ko('APP_URL en https', appUrl || 'APP_URL absente');
  else
    await check('Application joignable (APP_URL/sante)', async () => {
      const response = await fetch(`${appUrl}/sante`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    });

  await check('Base de données et migrations', async () => {
    const row = await asSystem(db, (trx) => sql<{ n: number; last: string }>`select count(*)::int as n, max(name) as last from migrations.kysely_migration`.execute(trx));
    return `${row.rows[0]?.n} migrations, dernière : ${row.rows[0]?.last}`;
  });

  await check('Compte de connexion à la base', async () => {
    const row = await sql<{ name: string; privileged: boolean }>`select rolname as name, (rolsuper or rolbypassrls) as privileged from pg_roles where rolname = session_user`.execute(db);
    if (row.rows[0]?.privileged !== false) throw new Error(`${row.rows[0]?.name ?? 'compte'} est superutilisateur : utiliser le compte applicatif`);
    return row.rows[0].name;
  });

  await check('Clé de chiffrement des jetons (SEC-02)', async () => {
    const cipher = TokenCipher.fromEnv(env);
    if (cipher.decrypt(cipher.encrypt('essai', 'recette'), 'recette') !== 'essai') throw new Error('chiffrement incohérent');
    const sample = await asSystem(db, (trx) => trx.selectFrom('social_tokens').select(['account_id', 'access_token_enc']).limit(1).executeTakeFirst());
    if (sample !== undefined) cipher.decrypt(sample.access_token_enc, sample.account_id);
    return sample === undefined ? 'aucun jeton encore enregistré' : 'jetons enregistrés lisibles';
  });

  // --- IA ---
  if (env['AI_MODE'] === 'fake') skip('Anthropic', 'AI_MODE=fake : IA simulée');
  else if (env['AI_MODE'] !== 'anthropic') ko('Anthropic', 'AI_MODE doit valoir « anthropic » : sans cela, la rédaction est à l’arrêt');
  else if (!env['ANTHROPIC_API_KEY']?.trim()) ko('Anthropic', 'ANTHROPIC_API_KEY absente : la rédaction est à l’arrêt');
  else
    await check('Anthropic : clé et modèle', async () => {
      const model = await verifyAnthropicModel(env['ANTHROPIC_API_KEY'] as string, env['AI_MODEL'] || 'claude-opus-5-5');
      return `${model.name} (${model.id})`;
    });

  // Images : chaque fournisseur de la chaîne, dans l'ordre de secours.
  const imageProviders = imageProvidersFromEnv(env).filter((name) => name !== 'fake');
  for (const name of imageProviders) {
    const missing = missingImageKeys(name, env);
    if (missing.length > 0) {
      ko(`Images ${name}`, `${missing.join(', ')} manquante(s) : fournisseur laissé de côté`);
      continue;
    }
    if (name === 'higgsfield') {
      await check('Images Higgsfield : clé', () => checkHiggsfieldKey(getJson, env['HIGGSFIELD_API_KEY_ID'] as string, env['HIGGSFIELD_API_KEY_SECRET'] as string));
      const costIssue = imageCostIssue('HIGGSFIELD_COST_USD', env['HIGGSFIELD_COST_USD']);
      if (costIssue === null) ok('Images Higgsfield : coût par image', `${env['HIGGSFIELD_COST_USD']} $ (${env['HIGGSFIELD_MODEL'] || HIGGSFIELD_DEFAULT_MODEL})`);
      else ko('Images Higgsfield : coût par image', costIssue);
    } else if (name === 'openai') {
      await check('Images OpenAI : clé et modèle', () => checkOpenAiImages(getJson, env['OPENAI_API_KEY'] as string, env['OPENAI_IMAGE_MODEL'] || OPENAI_DEFAULT_IMAGE_MODEL));
      const costIssue = imageCostIssue('OPENAI_IMAGE_COST_USD', env['OPENAI_IMAGE_COST_USD']);
      if (costIssue === null) ok('Images OpenAI : coût par image', `${env['OPENAI_IMAGE_COST_USD']} $`);
      else ko('Images OpenAI : coût par image', costIssue);
    } else if (name === 'bfl') {
      await check('Images Black Forest Labs : clé et solde', () => checkBflCredits(getJson, env['BFL_API_KEY'] as string, env['BFL_BASE_URL'] || BFL_BASE_URL));
    }
  }
  if (imageProviders.length === 0) skip('Images générées', imageProvidersFromEnv(env).includes('fake') ? 'simulées' : 'désactivées');
  else if (imageProviders.filter((name) => missingImageKeys(name, env).length === 0).length === 1) skip('Images : secours', 'un seul fournisseur configuré, pas de relais s’il tombe');

  // --- E-mails ---
  if (!env['BREVO_API_KEY'] || !env['MAIL_FROM']) ko('Brevo', 'BREVO_API_KEY et MAIL_FROM obligatoires : sans eux, aucun e-mail ne part');
  else
    await check('Brevo : clé et expéditeur validé', () => checkBrevoSender(getJson, env['BREVO_API_KEY'] as string, env['MAIL_FROM'] as string));

  // --- Paiement ---
  if (env['BILLING_MODE'] === 'fake') skip('Stripe', 'BILLING_MODE=fake : paiement simulé');
  else if (!env['STRIPE_SECRET_KEY']) ko('Stripe', 'STRIPE_SECRET_KEY absente : la souscription est impossible');
  else {
    const headers = { authorization: `Bearer ${env['STRIPE_SECRET_KEY']}`, 'Stripe-Version': STRIPE_API_VERSION };
    await check('Stripe : clé', async () => {
      const issue = stripeKeyIssue(env['STRIPE_SECRET_KEY'] as string, rehearsal);
      if (issue !== null) throw new Error(issue);
      const balance = await getJson('https://api.stripe.com/v1/balance', headers);
      if (balance.status !== 200) throw new Error(`clé refusée (HTTP ${balance.status})`);
      return env['STRIPE_SECRET_KEY']?.includes('_live_') ? 'clé live' : 'clé de test (recette)';
    });
    await check('Stripe Tax', () => checkStripeTax(getJson, headers));
    await check('Stripe : portail client', () => checkStripePortal(getJson, headers));
    await check('Stripe : prix des formules et des packs', async () => {
      const plans = await asSystem(db, (trx) => trx.selectFrom('plans').select(['key', 'stripe_price_monthly', 'stripe_price_yearly', 'price_monthly_cents', 'price_yearly_cents']).where('active', '=', true).execute());
      const packs = await asSystem(db, (trx) => trx.selectFrom('quota_pack_offers').select(['key', 'stripe_price', 'price_cents']).where('active', '=', true).execute());
      // Chaque identifiant Stripe, avec le montant affiché au client et la périodicité attendue.
      const expected = new Map<string, { cents: number | null; interval: 'month' | 'year' | null }>();
      for (const p of plans) {
        if (p.stripe_price_monthly !== null) expected.set(p.stripe_price_monthly, { cents: p.price_monthly_cents, interval: 'month' });
        if (p.stripe_price_yearly !== null) expected.set(p.stripe_price_yearly, { cents: p.price_yearly_cents, interval: 'year' });
      }
      for (const p of packs) if (p.stripe_price !== null) expected.set(p.stripe_price, { cents: p.price_cents, interval: null });
      if (expected.size === 0) throw new Error('aucun prix Stripe renseigné dans les formules (décision 0007)');
      for (const [id, wanted] of expected) {
        const price = await getJson(`https://api.stripe.com/v1/prices/${encodeURIComponent(id)}`, headers);
        if (price.status !== 200) throw new Error(`prix ${id} introuvable chez Stripe`);
        const problem = stripePriceProblem(wanted, price.body);
        if (problem !== null) throw new Error(`prix ${id} : ${problem}`);
      }
      return `${expected.size} prix vérifiés (montant, devise, hors taxes, périodicité)`;
    });
    if (!env['STRIPE_WEBHOOK_SECRET']?.startsWith('whsec_')) ko('Stripe : secret du webhook', 'STRIPE_WEBHOOK_SECRET absent ou mal formé');
    else
      await check('Stripe : webhook déclaré', async () => {
        const hooks = await getJson('https://api.stripe.com/v1/webhook_endpoints?limit=100', headers);
        const endpoint = ((hooks.body['data'] as { url?: string; status?: string; api_version?: string | null; enabled_events?: string[] }[] | undefined) ?? []).find((h) => h.url === `${appUrl}/api/stripe/webhook`);
        if (endpoint === undefined) throw new Error(`aucun webhook vers ${appUrl}/api/stripe/webhook`);
        if (endpoint.status !== 'enabled') throw new Error('webhook désactivé');
        if (endpoint.api_version !== STRIPE_API_VERSION) throw new Error(`webhook à déclarer avec la version d’API ${STRIPE_API_VERSION}`);
        const needed = ['checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed'];
        const events = endpoint.enabled_events ?? [];
        const missing = events.includes('*') ? [] : needed.filter((e) => !events.includes(e));
        if (missing.length > 0) throw new Error(`événements manquants : ${missing.join(', ')}`);
      });
  }

  // --- LinkedIn ---
  if (env['LINKEDIN_MODE'] === 'fake') skip('LinkedIn', 'LINKEDIN_MODE=fake : rien ne part chez LinkedIn');
  else if (!env['LINKEDIN_CLIENT_ID'] || !env['LINKEDIN_CLIENT_SECRET']) ko('LinkedIn', 'LINKEDIN_CLIENT_ID et LINKEDIN_CLIENT_SECRET obligatoires');
  else {
    ok('LinkedIn : application configurée', `adresse de retour à déclarer : ${appUrl}/comptes/connecter/retour`);
    await check('LinkedIn : connexions des comptes', async () => {
      const rows = await asSystem(db, (trx) => trx.selectFrom('social_accounts').select(['status', sql<number>`count(*)::int`.as('n')]).groupBy('status').execute());
      const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
      if ((by['expired'] ?? 0) > 0) throw new Error(`${by['expired']} compte(s) à reconnecter`);
      return rows.length === 0 ? 'aucun compte connecté' : rows.map((r) => `${r.n} ${r.status}`).join(', ');
    });
    const communityApi = env['LINKEDIN_COMMUNITY_API'] === 'true';
    const scopes = connectionScopes(communityApi);
    ok('LinkedIn : permissions demandées', `${scopes.join(' ')}${communityApi ? '' : ' (profils seulement : LINKEDIN_COMMUNITY_API=false)'}`);
    await check('LinkedIn : permissions des connexions', async () => {
      const tokens = await asSystem(db, (trx) => trx.selectFrom('social_tokens as t').innerJoin('social_accounts as a', 'a.id', 't.account_id').select(['t.scopes', 'a.kind']).where('a.status', 'in', ['connected', 'expiring']).execute());
      const pages = tokens.filter((t) => t.kind === 'page');
      const profiles = tokens.filter((t) => t.kind === 'profile');
      const blocked = missingScopeCount(pages, PAGE_SCOPES) + missingScopeCount(profiles, PROFILE_SCOPES);
      if (blocked > 0) throw new Error(`${blocked} connexion(s) sans le droit de publier : à reconnecter`);
      // Un profil connecté avant l'accès aux pages continue de publier ; il reconnecte une fois.
      const toRenew = missingScopeCount(profiles, scopes);
      if (toRenew > 0) skip('LinkedIn : profils à reconnecter', `${toRenew} profil(s) publient toujours, reconnexion utile pour les nouvelles permissions`);
      return `${tokens.length} connexion(s)`;
    });
  }

  // --- Connexions facultatives ---
  for (const [name, id, secret, discovery] of [
    ['Google', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'https://accounts.google.com/.well-known/openid-configuration'],
    ['Microsoft', 'MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET', 'https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration'],
  ] as const) {
    if (env['SSO_MODE'] === 'fake') skip(`Connexion ${name}`, 'simulée');
    else if (!env[id]) skip(`Connexion ${name}`, 'non configurée (facultative)');
    else if (!env[secret]) ko(`Connexion ${name}`, `${secret} absent`);
    else
      await check(`Connexion ${name}`, async () => {
        const doc = await getJson(discovery, {});
        if (doc.status !== 200) throw new Error(`fournisseur injoignable (HTTP ${doc.status})`);
        return `adresse de retour à déclarer : ${appUrl}/connexion/sso/${name.toLowerCase()}/retour`;
      });
  }
  if (env['CANVA_MODE'] === 'fake') skip('Canva', 'simulé');
  else if (!env['CANVA_CLIENT_ID']) skip('Canva', 'non configuré (facultatif)');
  else if (!env['CANVA_CLIENT_SECRET']) ko('Canva', 'CANVA_CLIENT_SECRET absent');
  else ok('Canva : App configurée', `clés vérifiées à la première connexion d’un client ; adresse de retour à déclarer : ${appUrl}/visuels/canva/retour`);

  if (!env['SUPPORT_EMAIL']) ko('Adresse du support (SUPPORT_EMAIL)', 'absente : les signalements de contenu ne sont pas reçus');
  else ok('Adresse du support', env['SUPPORT_EMAIL']);
} finally {
  await db.destroy();
}

const mark = { ok: '✔', ko: '✘', skip: '–' } as const;
for (const r of results) console.log(`${mark[r.status]} ${r.label}${r.detail ? ` : ${r.detail}` : ''}`);
const failures = results.filter((r) => r.status === 'ko').length;
console.log(failures === 0 ? '\nTout ce qui est configuré est en ordre.' : `\n${failures} point(s) à corriger.`);
process.exitCode = failures === 0 ? 0 : 1;

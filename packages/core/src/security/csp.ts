/**
 * Politique de sécurité du contenu (CSP) des pages de l'application.
 *
 * - Scripts : uniquement ceux portant le nonce de la requête, que Next.js pose sur les siens.
 * - Styles en ligne autorisés : l'interface utilise l'attribut style.
 * - Images : le site, les aperçus locaux (blob, data) et les photos de profil LinkedIn.
 * - Vidéos : celles du site seulement (aperçu d'un post vidéo).
 * - Formulaires : une action serveur peut rediriger vers la connexion LinkedIn, Google,
 *   Microsoft, Canva ou le paiement Stripe ; Chromium contrôle aussi ces redirections.
 */
const FORM_TARGETS = [
  'https://www.linkedin.com',
  'https://accounts.google.com',
  'https://login.microsoftonline.com',
  'https://www.canva.com',
  'https://checkout.stripe.com',
  'https://billing.stripe.com',
] as const;

export function contentSecurityPolicy(nonce: string, options: { readonly development: boolean }): string {
  const scripts = ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", ...(options.development ? ["'unsafe-eval'"] : [])];
  return [
    "default-src 'self'",
    `script-src ${scripts.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://*.licdn.com",
    "font-src 'self'",
    `connect-src 'self'${options.development ? ' ws: wss:' : ''}`,
    // M4 : la vidéo d'un post se lit dans l'aperçu, depuis /media ou la page de validation.
    "media-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    `form-action 'self' ${FORM_TARGETS.join(' ')}`,
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * Réponses qui ne sont pas des pages : médias et aperçus (qui portent leur propre CSP stricte),
 * exports, rapport PDF, supervision, connecteur MCP. La politique des pages ne s'y applique pas.
 */
const NON_PAGE_ROUTES = [
  /^\/media\//,
  /^\/valider\/[^/]+\/media\//,
  /^\/admin\/galerie\/apercu\/?$/,
  /^\/visuels\/[^/]+\/modeles\/[^/]+\/apercu\/?$/,
  /^\/(abonnement|planning|tableau)\/[^/]+\/export\/?$/,
  /^\/tableau\/[^/]+\/rapport\/?$/,
  /^\/moi\/export\/?$/,
  /^\/sante(\/|$)/,
  /^\/llms\.txt$/,
  // M12 : logo d'une agence, servi avec ses propres en-têtes.
  /^\/logo-agence\/[^/]+\/?$/,
  // M17 : connecteur MCP et serveur d'autorisation, qui posent leurs propres en-têtes.
  /^\/mcp\/?$/,
  /^\/\.well-known\//,
  /^\/oauth\/(token|register|authorize\/decision)\/?$/,
];

export function isPageRoute(pathname: string): boolean {
  return !NON_PAGE_ROUTES.some((route) => route.test(pathname));
}

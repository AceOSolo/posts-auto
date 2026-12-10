/** En-tête et pied de page du site public, en français et en anglais. Rendu serveur, sans JavaScript. */
import Link from 'next/link';
import { Logo } from '../../components/logo.tsx';

type Locale = 'fr' | 'en';

interface HeaderLink {
  readonly href: string;
  readonly label: string;
}

const HEADER: Record<Locale, { home: string; menu: string; large: readonly HeaderLink[]; pricing: HeaderLink; login: string; trial: string }> = {
  fr: {
    home: 'Rostra, accueil',
    menu: 'Menu',
    large: [
      { href: '/#fonctionnement', label: 'Comment ça marche' },
      { href: '/pme-eti', label: 'PME et ETI' },
      { href: '/agences', label: 'Agences' },
    ],
    pricing: { href: '/tarifs', label: 'Tarifs' },
    login: 'Connexion',
    trial: 'Essai gratuit',
  },
  en: {
    home: 'Rostra, home',
    menu: 'Menu',
    large: [
      { href: '/en#how', label: 'How it works' },
      { href: '/en#faq-en', label: 'FAQ' },
      { href: '/en#demo', label: 'Book a demo' },
    ],
    pricing: { href: '/en#pricing', label: 'Pricing' },
    login: 'Log in',
    trial: 'Free trial',
  },
};

/** Une ancre de page s'ouvre par un lien simple ; les autres adresses par le routeur. */
function SiteLink({ link, className }: { link: HeaderLink; className?: string }) {
  return link.href.includes('#') ? (
    <a href={link.href} className={className}>
      {link.label}
    </a>
  ) : (
    <Link href={link.href} className={className}>
      {link.label}
    </Link>
  );
}

export function SiteHeader({ locale }: { locale: Locale }) {
  const t = HEADER[locale];
  return (
    <header className="site-header">
      <Link href={locale === 'en' ? '/en' : '/'} className="brand" aria-label={t.home}>
        <Logo title="Rostra" />
      </Link>
      <nav aria-label="Site">
        {t.large.map((link) => (
          <SiteLink key={link.href} link={link} className="nav-large" />
        ))}
        <SiteLink link={t.pricing} className="nav-large" />
        {locale === 'fr' ? (
          <Link href="/en" hrefLang="en" lang="en" className="nav-large lien-english">
            English
          </Link>
        ) : (
          <Link href="/" hrefLang="fr" lang="fr" className="nav-large">
            Français
          </Link>
        )}
        <Link href="/connexion" className="nav-large">
          {t.login}
        </Link>
        <Link href="/inscription" className="button primary">
          {t.trial}
        </Link>
        {/* Téléphone : la barre garde l'essai, tout le reste passe dans un menu sans JavaScript. */}
        <details className="menu-tel">
          <summary>{t.menu}</summary>
          <div>
            {t.large.map((link) => (
              <SiteLink key={link.href} link={link} />
            ))}
            <SiteLink link={t.pricing} />
            {locale === 'fr' ? (
              <Link href="/en" hrefLang="en" lang="en">
                English
              </Link>
            ) : (
              <Link href="/" hrefLang="fr" lang="fr">
                Français
              </Link>
            )}
            <Link href="/connexion">{t.login}</Link>
          </div>
        </details>
      </nav>
    </header>
  );
}

const FOOTER: Record<Locale, { signature: string; columns: readonly { id: string; title: string; links: readonly HeaderLink[] }[]; note: (editor: string) => string }> = {
  fr: {
    signature: 'Prenez la parole.',
    columns: [
      {
        id: 'pied-produit',
        title: 'Produit',
        links: [
          { href: '/#fonctionnement', label: 'Comment ça marche' },
          { href: '/tarifs', label: 'Tarifs' },
          { href: '/comment-fonctionne-la-redaction', label: 'Comment fonctionne la rédaction' },
          { href: '/#faq', label: 'Questions fréquentes' },
          { href: '/testeur-post-linkedin', label: 'Testeur de post LinkedIn' },
          { href: '/exemple-de-post-linkedin', label: 'Exemple de post pour votre entreprise' },
          // M14 : centre d'aide, état du service et nouveautés.
          { href: '/aide', label: 'Centre d’aide' },
          { href: '/statut', label: 'État du service' },
          { href: '/nouveautes', label: 'Nouveautés' },
        ],
      },
      {
        id: 'pied-solutions',
        title: 'Pour qui',
        links: [
          { href: '/pme-eti', label: 'PME et ETI' },
          { href: '/agences', label: 'Agences et freelances' },
        ],
      },
      {
        id: 'pied-confiance',
        title: 'Confiance',
        links: [
          { href: '/confiance', label: 'Sécurité et RGPD' },
          { href: '/sous-traitants', label: 'Sous-traitants' },
          { href: '/accord-sous-traitance', label: 'Accord de sous-traitance' },
          { href: '/confidentialite', label: 'Confidentialité' },
          { href: '/cookies', label: 'Cookies' },
        ],
      },
      {
        id: 'pied-legal',
        title: 'Informations légales',
        links: [
          { href: '/mentions-legales', label: 'Mentions légales' },
          { href: '/cgu', label: 'Conditions d’utilisation' },
          { href: '/cgv', label: 'Conditions de vente' },
        ],
      },
    ],
    note: (editor) => `Rostra est un service édité par ${editor}. Données hébergées dans l’Union européenne. LinkedIn est une marque de LinkedIn Corporation ; Rostra n’est ni affilié à LinkedIn ni approuvé par LinkedIn.`,
  },
  en: {
    signature: 'Take the floor.',
    columns: [
      {
        id: 'pied-produit',
        title: 'Product',
        links: [
          { href: '/en#how', label: 'How it works' },
          { href: '/en#pricing', label: 'Pricing' },
          { href: '/en#faq-en', label: 'FAQ' },
        ],
      },
      {
        id: 'pied-confiance',
        title: 'Trust (in French)',
        links: [
          { href: '/confiance', label: 'Security and GDPR' },
          { href: '/sous-traitants', label: 'Subprocessors' },
          { href: '/accord-sous-traitance', label: 'Data processing agreement' },
          { href: '/confidentialite', label: 'Privacy policy' },
          { href: '/cookies', label: 'Cookies' },
        ],
      },
      {
        id: 'pied-legal',
        title: 'Legal (in French)',
        links: [
          { href: '/mentions-legales', label: 'Legal notice' },
          { href: '/cgu', label: 'Terms of use' },
          { href: '/cgv', label: 'Terms of sale' },
        ],
      },
    ],
    note: (editor) => `Rostra is a service published by ${editor}. Data hosted in the European Union. LinkedIn is a trademark of LinkedIn Corporation; Rostra is neither affiliated with nor endorsed by LinkedIn.`,
  },
};

export function SiteFooter({ locale, editor }: { locale: Locale; editor: string }) {
  const t = FOOTER[locale];
  return (
    <footer className="site-footer">
      <div className="footer-brand">
        <Logo title="Rostra" />
        <p className="signature">{t.signature}</p>
      </div>
      <div className="footer-colonnes">
        {t.columns.map((column) => (
          <nav key={column.id} aria-labelledby={column.id}>
            <h2 id={column.id}>{column.title}</h2>
            {column.links.map((link) => (
              <SiteLink key={link.href} link={link} />
            ))}
          </nav>
        ))}
      </div>
      <p className="muted">{t.note(editor)}</p>
    </footer>
  );
}

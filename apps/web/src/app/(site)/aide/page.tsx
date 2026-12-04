import Link from 'next/link';
import { appUrl } from '../../../server/context.ts';
import { JsonLd, PageIntro, breadcrumbSchema, pageMetadata } from '../vitrine.tsx';
import { HELP_ARTICLES, HELP_THEMES } from './articles.ts';

export const dynamic = 'force-dynamic';

export const metadata = pageMetadata('Centre d’aide | Rostra', 'Connecter LinkedIn, valider un post, régler la rédaction, gérer son abonnement : les réponses aux questions les plus fréquentes sur Rostra.', '/aide');

/** M14 (docs/cadrage/02-ce-qui-manque.md) : centre d'aide public. */
export default function HelpIndexPage() {
  return (
    <main className="site-main vitrine">
      <JsonLd data={breadcrumbSchema(appUrl(), 'Centre d’aide', '/aide')} />
      <PageIntro crumb="Centre d’aide" title="Centre d’aide" lead="Les réponses aux questions les plus fréquentes, en quelques lignes.">
        <></>
      </PageIntro>
      {HELP_THEMES.map((theme, i) => (
        <section key={theme} className={`bloc${i % 2 === 0 ? ' blanc' : ''}`} aria-labelledby={`theme-${i}`}>
          <div className="wrap">
            <h2 id={`theme-${i}`}>{theme}</h2>
            <ul className="cartes">
              {HELP_ARTICLES.filter((a) => a.theme === theme).map((article) => (
                <li key={article.slug}>
                  <h3>
                    <Link href={`/aide/${article.slug}`}>{article.title}</Link>
                  </h3>
                  <p>{article.summary}</p>
                </li>
              ))}
            </ul>
          </div>
        </section>
      ))}
    </main>
  );
}

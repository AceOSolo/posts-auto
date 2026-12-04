import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { appUrl } from '../../../../server/context.ts';
import { JsonLd, PageIntro, breadcrumbSchema, pageMetadata } from '../../vitrine.tsx';
import { HELP_ARTICLES, helpArticle } from '../articles.ts';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const article = helpArticle((await params).slug);
  return article === null ? { title: 'Aide' } : pageMetadata(`${article.title} | Aide Rostra`, article.summary, `/aide/${article.slug}`);
}

/** M14 : un article du centre d'aide. */
export default async function HelpArticlePage({ params }: { params: Promise<{ slug: string }> }) {
  const article = helpArticle((await params).slug);
  if (article === null) notFound();
  const related = HELP_ARTICLES.filter((a) => a.theme === article.theme && a.slug !== article.slug);
  return (
    <main className="site-main vitrine">
      <JsonLd data={breadcrumbSchema(appUrl(), article.title, `/aide/${article.slug}`)} />
      <PageIntro crumb="Centre d’aide" title={article.title} lead={article.summary}>
        <></>
      </PageIntro>
      <section className="bloc blanc" aria-label={article.title}>
        <div className="wrap">
          {article.steps !== undefined && (
            <ol>
              {article.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          )}
          {article.paragraphs.map((p) => (
            <p key={p}>{p}</p>
          ))}
          <p>
            <Link href="/aide">← Toutes les questions</Link>
          </p>
        </div>
      </section>
      {related.length > 0 && (
        <section className="bloc" aria-labelledby="voir-aussi">
          <div className="wrap">
            <h2 id="voir-aussi">Voir aussi</h2>
            <ul>
              {related.map((a) => (
                <li key={a.slug}>
                  <Link href={`/aide/${a.slug}`}>{a.title}</Link>
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}
    </main>
  );
}

import { expressSample } from '@posts-auto/services';
import { appUrl, database } from '../../../server/context.ts';
import { FaqList, type FaqItem, FinalCta, JsonLd, PageIntro, TrialActions, breadcrumbSchema, faqSchema, pageMetadata } from '../vitrine.tsx';
import { expressSampleAction } from './actions.ts';
import styles from '../testeur-post-linkedin/testeur.module.css';

export const dynamic = 'force-dynamic';

export const metadata = pageMetadata(
  'Exemple de post LinkedIn pour votre entreprise, rédigé à partir de votre site | Rostra',
  'Donnez l’adresse de votre site : Rostra rédige un exemple de post LinkedIn pour votre entreprise, sans rien inventer. Gratuit, sans inscription.',
  '/exemple-de-post-linkedin',
);

const ERREURS: Readonly<Record<string, string>> = {
  site_requis: 'Indiquez l’adresse du site de l’entreprise, par exemple votre-entreprise.fr.',
  site_illisible: 'Le site n’a pas pu être lu. Vérifiez l’adresse, ou essayez la page d’accueil.',
  site_sans_texte: 'La page d’accueil du site ne contient presque pas de texte lisible.',
  trop_d_essais: 'Vous avez fait plusieurs essais : réessayez dans une heure, ou créez votre compte pour aller plus loin.',
  outil_sature: 'L’outil a beaucoup servi aujourd’hui : réessayez demain, ou créez votre compte.',
};

const FAQ: readonly FaqItem[] = [
  { q: 'D’où viennent les informations du post ?', a: 'Uniquement de la page de votre site. Quand une information manque, un chiffre ou un nom de client par exemple, Rostra laisse un passage [À COMPLÉTER] au lieu de l’inventer.' },
  { q: 'Le post est-il publié ?', a: 'Non. C’est un exemple, visible seulement par celles et ceux qui ont le lien, pendant 7 jours. Rien n’est publié sur LinkedIn.' },
  { q: 'Et avec un compte Rostra ?', a: 'Rostra apprend votre ligne éditoriale et la voix de chaque personne, rédige les posts de la semaine, les fait valider en un geste et les publie au bon moment.' },
];

/** M16 (docs/cadrage/02-ce-qui-manque.md), outil 3 : un post d'exemple à partir du site, sans compte. */
export default async function ExpressSamplePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { r, erreur } = await searchParams;
  const sample = typeof r === 'string' ? await expressSample(database(), r, new Date()) : null;
  const error = typeof erreur === 'string' ? ERREURS[erreur] : undefined;
  return (
    <main className="site-main vitrine">
      <JsonLd data={[breadcrumbSchema(appUrl(), 'Exemple de post LinkedIn', '/exemple-de-post-linkedin'), faqSchema(FAQ)]} />
      <PageIntro crumb="Exemple de post LinkedIn" title="Votre premier post LinkedIn, à partir de votre site" lead="Donnez l’adresse de votre site : Rostra rédige un exemple de post pour votre entreprise, sans rien inventer.">
        <></>
      </PageIntro>

      <section id="outil" className="bloc blanc" aria-labelledby="outil-titre">
        <div className="wrap">
          <h2 id="outil-titre" className="visually-hidden">
            Rédiger un exemple
          </h2>
          {error !== undefined && (
            <p className="flash error" role="alert">
              {error}
            </p>
          )}
          <form action={expressSampleAction} className="stack">
            <label htmlFor="site">Adresse du site de l’entreprise</label>
            <input id="site" name="site" required maxLength={300} placeholder="votre-entreprise.fr" inputMode="url" autoComplete="url" />
            <label htmlFor="entreprise">Nom de l’entreprise (facultatif)</label>
            <input id="entreprise" name="entreprise" maxLength={120} autoComplete="organization" />
            <button type="submit" className="button primary">
              Rédiger mon exemple
            </button>
          </form>
          <p className="hint">Comptez une quinzaine de secondes. Trois essais par heure.</p>
        </div>
      </section>

      {sample !== null && (
        <section id="resultat" className="bloc" aria-labelledby="resultat-titre">
          <div className="wrap">
            <h2 id="resultat-titre">{sample.company ? `Le post d’exemple de ${sample.company}` : 'Votre post d’exemple'}</h2>
            <div className={styles.preview}>
              <p className={styles.text}>{sample.body}</p>
            </div>
            <p className="hint">
              Rédigé à partir de {sample.website}.{sample.body.includes('[À COMPLÉTER') && ' Les passages [À COMPLÉTER] sont des informations absentes du site, que Rostra n’invente jamais.'}
            </p>
            <p>Avec l’essai gratuit, trois autres posts rédigés à partir de ce site vous attendent dès le démarrage.</p>
            <TrialActions signupHref={`/inscription?depuis=exemple&exemple=${sample.id}`} />
          </div>
        </section>
      )}

      <section className="bloc" aria-labelledby="questions">
        <div className="wrap">
          <h2 id="questions">Questions fréquentes</h2>
          <FaqList items={FAQ} />
        </div>
      </section>

      <FinalCta
        title="Des posts comme celui-ci, chaque semaine"
        text="Rostra rédige les posts de votre entreprise et de vos collaborateurs, les fait valider en un geste et les publie au bon moment."
        signupHref={sample === null ? '/inscription?depuis=exemple' : `/inscription?depuis=exemple&exemple=${sample.id}`}
      />
    </main>
  );
}

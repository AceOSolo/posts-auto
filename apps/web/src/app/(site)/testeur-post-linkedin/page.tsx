import { appUrl } from '../../../server/context.ts';
import { FaqList, type FaqItem, FinalCta, JsonLd, PageIntro, breadcrumbSchema, faqSchema, pageMetadata } from '../vitrine.tsx';
import { PostTester } from './post-tester.tsx';

export const dynamic = 'force-dynamic';

export const metadata = pageMetadata(
  'Testeur de post LinkedIn : aperçu « voir plus » et tournures IA | Rostra',
  'Collez votre post LinkedIn : voyez ce que le lecteur lit avant « voir plus » sur son téléphone, sa longueur, et les tournures qui sonnent écrites par une IA. Gratuit, sans inscription.',
  '/testeur-post-linkedin',
);

const FAQ: readonly FaqItem[] = [
  {
    q: 'Où LinkedIn coupe-t-il un post ?',
    a: 'Sur téléphone, LinkedIn montre environ trois lignes, soit à peu près 210 caractères, puis « … voir plus ». Une ligne vide compte comme une ligne : une accroche aérée est coupée plus tôt.',
  },
  {
    q: 'Pourquoi éviter les tournures qui sonnent écrites par une IA ?',
    a: 'Depuis juillet 2026, LinkedIn permet à ses membres de signaler un post qui ressemble à du contenu généré par IA, et un post signalé est moins diffusé. Les formules toutes faites et les structures répétitives sont les plus vite repérées.',
  },
  {
    q: 'Mon texte est-il envoyé quelque part ?',
    a: 'Non. L’analyse se fait dans votre navigateur ; le texte n’est ni envoyé ni enregistré.',
  },
  {
    q: 'Quelle longueur pour un post LinkedIn ?',
    a: 'LinkedIn accepte jusqu’à 3 000 caractères. Ce qui compte d’abord, c’est l’accroche : les deux premières lignes décident si le lecteur ouvre le reste.',
  },
];

/** M16 (docs/cadrage/02-ce-qui-manque.md) : outil gratuit, sans IA ni inscription. */
export default function PostTesterPage() {
  return (
    <main className="site-main vitrine">
      <JsonLd data={[breadcrumbSchema(appUrl(), 'Testeur de post LinkedIn', '/testeur-post-linkedin'), faqSchema(FAQ)]} />
      <PageIntro
        crumb="Testeur de post LinkedIn"
        title="Testez votre post LinkedIn avant de le publier"
        lead="Ce que le lecteur voit avant « voir plus » sur son téléphone, la longueur, et les tournures qui sonnent écrites par une IA."
      >
        <></>
      </PageIntro>

      <section className="bloc blanc" aria-labelledby="testeur">
        <div className="wrap">
          <h2 id="testeur" className="visually-hidden">
            Testeur
          </h2>
          <PostTester />
        </div>
      </section>

      <section className="bloc" aria-labelledby="questions">
        <div className="wrap">
          <h2 id="questions">Questions fréquentes</h2>
          <FaqList items={FAQ} />
        </div>
      </section>

      <FinalCta
        title="Des posts qui sonnent comme vous, chaque semaine"
        text="Rostra apprend la voix de chacun à partir de ses anciens posts, rédige, fait valider en un geste et publie au bon moment."
        signupHref="/inscription?depuis=testeur"
      />
    </main>
  );
}

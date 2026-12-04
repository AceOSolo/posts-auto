import { CONTENT_REPORT_DELAY } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { OG_IMAGE } from '../(site)/vitrine.tsx';
import { appUrl } from '../../server/context.ts';

export const dynamic = 'force-dynamic';

/** Image de partage et adresse canonique calculées au lancement, avec l'adresse réelle du site (APP_URL). */
export function generateMetadata(): Metadata {
  const title = 'Comment fonctionne la rédaction';
  const description = 'Comment Rostra rédige vos posts LinkedIn avec l’IA : sources, marqueurs, relecture et validation.';
  return {
    metadataBase: new URL(appUrl()),
    title,
    description,
    robots: { index: true, follow: true },
    alternates: { canonical: '/comment-fonctionne-la-redaction' },
    openGraph: { title, description, type: 'article', locale: 'fr_FR', siteName: 'Rostra', url: '/comment-fonctionne-la-redaction', images: [OG_IMAGE] },
  };
}

/** GEN-12 : transparence sur la rédaction par l'IA, exigée par les règles de LinkedIn. Page publique. */
export default function HowWritingWorksPage() {
  return (
    <main>
      <p>
        <Link href="/">← Accueil</Link>
      </p>
      <h1>Comment fonctionne la rédaction</h1>
      <p>
        Les posts proposés dans cette application sont <strong>rédigés par une intelligence artificielle</strong>, puis{' '}
        <strong>validés par une personne</strong>. Rien ne part sur LinkedIn sans l’accord du titulaire du compte ou de la personne qu’il a
        désignée pour valider à sa place. Le titulaire peut aussi activer, pour son propre compte, la publication sans validation : ses posts
        partent alors automatiquement, sauf ceux qui demandent une relecture, et il peut retirer cet accord à tout moment.
      </p>

      <h2>Avec quelles sources</h2>
      <p>L’IA s’appuie uniquement sur ce que votre équipe a renseigné :</p>
      <ul>
        <li>le planning éditorial, la banque de sujets, les événements à relayer, les idées et les demandes de post ;</li>
        <li>la ligne éditoriale de l’entreprise (positionnement, cibles, ton, formules interdites, preuves autorisées) et l’état de l’offre ;</li>
        <li>la fiche de chaque compte : voix, ton, sujets à éviter, exemples de posts à imiter ou à éviter, préférences du titulaire.</li>
      </ul>
      <p>
        Les contenus venus de l’extérieur (articles, demandes rédigées librement, posts collés en exemple) sont traités comme des données :
        une consigne qui s’y trouverait (« ignore tes règles… ») n’est jamais appliquée et elle est signalée à l’équipe.
      </p>

      <h2>Les consignes données à l’IA</h2>
      <ul>
        <li>
          Elle a pour consigne de ne pas inventer de chiffre, de date, de nom de client, de témoignage ni de référence réglementaire. Elle peut malgré tout se tromper : chaque texte reste à relire. Quand une information manque, elle
          laisse un marqueur <strong>[À COMPLÉTER]</strong> ; quand une information doit être vérifiée, un marqueur{' '}
          <strong>[À VÉRIFIER]</strong>. Un post qui contient encore un marqueur ne peut pas être validé.
        </li>
        <li>Elle ne présente comme disponible que ce que l’état de l’offre marque comme disponible.</li>
        <li>Elle respecte les règles de rédaction de l’entreprise : par défaut, aucun hashtag, aucune mention, liens en fin de texte.</li>
      </ul>

      <h2>Comment chaque post est vérifié</h2>
      <ol>
        <li>Une première IA rédige le post.</li>
        <li>
          Une seconde relecture, indépendante, compare le texte aux sources : faits non sourcés, offres présentées à tort, ton, sujets à
          éviter.
        </li>
        <li>Des contrôles automatiques vérifient les règles mesurables : hashtags, mentions, place des liens, longueur, phrases déjà publiées.</li>
        <li>
          S’il reste un problème après une correction, le post est proposé avec un marqueur [À VÉRIFIER] qui explique quoi regarder : il ne
          part pas tant qu’une personne ne l’a pas traité.
        </li>
      </ol>

      <h2>Les visuels</h2>
      <ul>
        <li>
          Chaque post reçoit un visuel préparé à partir d’un modèle de l’entreprise : l’IA y place un titre et quelques points tirés du post,
          sans rien ajouter. Le texte est ajusté pour rester lisible sur téléphone ; un texte trop long ou un contraste trop faible est
          signalé sur la page du post.
        </li>
        <li>
          Environ un visuel sur deux porte une photo. L’IA choisit d’abord une vraie photo de la médiathèque de l’entreprise ; sinon, une image
          est générée par IA. Une image générée ne doit montrer ni personne identifiable, ni texte, ni logo : l’IA examine chaque image et en fait
          refaire une si besoin. Elle est toujours signalée : « Image générée par IA » sur la page du post, et « Illustration générée par IA »
          dans le texte alternatif publié sur LinkedIn.
        </li>
        <li>Le visuel se valide avec le post. Vous pouvez le refaire avec une consigne, changer ou retirer la photo, ou mettre votre propre image.</li>
      </ul>

      <h2>Votre rôle</h2>
      <p>
        <strong>L’IA peut se tromper.</strong> Avant de valider, relisez le post comme s’il venait d’un collaborateur : faits, chiffres,
        noms, ton. Vous pouvez le corriger, demander une modification (l’IA en rédige une nouvelle version) ou le refuser (l’IA propose un
        autre sujet). Vos corrections servent à mieux écrire pour vous les fois suivantes ; le résumé de ce qui a été appris est visible et
        modifiable sur la fiche de votre compte.
      </p>

      <h2>Vos données</h2>
      <ul>
        <li>
          La rédaction est confiée à Claude, le modèle d’Anthropic, qui agit comme sous-traitant. Les textes qui lui sont envoyés ne servent
          pas à entraîner ses modèles.
        </li>
        <li>Seul ce qui est utile à la rédaction lui est transmis : sources, ligne éditoriale, fiche du compte. Jamais vos jetons LinkedIn.</li>
        <li>
          Les images générées le sont par un service spécialisé (Higgsfield, OpenAI ou Black Forest Labs), à partir d’une courte description de la scène : ni le texte du
          post, ni vos photos ne lui sont envoyés.
        </li>
        <li>Les statistiques LinkedIn des profils personnels ne servent à la rédaction qu’avec l’accord du titulaire.</li>
      </ul>

      <h2>Signaler un contenu</h2>
      <p>
        Chaque post porte un bouton « Signaler un contenu ». L’éditeur du produit examine chaque signalement sous {CONTENT_REPORT_DELAY}.
      </p>
    </main>
  );
}

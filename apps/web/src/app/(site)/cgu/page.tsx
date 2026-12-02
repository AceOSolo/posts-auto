import Link from 'next/link';
import { Champ, Editeur, LegalPage, legalMetadata } from '../legal.tsx';

export const generateMetadata = () => legalMetadata('Conditions générales d’utilisation', 'Accès, validation des posts, connexion à LinkedIn et usages autorisés du service Rostra.', '/cgu');

/** SIT-04 : conditions générales d'utilisation. */
export default function TermsOfUsePage() {
  return (
    <LegalPage title="Conditions générales d’utilisation" updated="23 novembre 2026">
      <h2>1. Objet</h2>
      <p>
        Les présentes conditions régissent l’utilisation du service Rostra : planification, rédaction assistée par intelligence artificielle, validation et publication de posts
        sur LinkedIn pour le compte d’une organisation cliente et des personnes qu’elle invite.
      </p>
      <h2>2. Comptes et accès</h2>
      <p>
        L’accès se fait par un lien de connexion envoyé par e-mail, ou par un compte Google ou Microsoft d’une adresse vérifiée. La double authentification est obligatoire pour les
        propriétaires et les administrateurs. Chacun est responsable de la confidentialité de sa messagerie et de ses appareils.
      </p>
      <h2>3. Validation et responsabilité des contenus</h2>
      <p>
        Chaque post est soumis à la validation de son titulaire ou d’une personne qu’il a désignée. Le titulaire peut aussi activer, pour son propre compte, la publication sans validation : il donne alors son accord pour que ses posts partent automatiquement, à l’exception de ceux qui
        demandent une relecture, et il peut retirer cet accord à tout moment.
      </p>
      <p>
        Les textes proposés par l’IA peuvent contenir des erreurs : le titulaire et la personne qui valide restent responsables du contenu publié sous leur nom ou celui de leur organisation. Les marqueurs « À COMPLÉTER » et « À VÉRIFIER » doivent être traités avant publication. Voir{' '}
        <Link href="/comment-fonctionne-la-redaction">comment fonctionne la rédaction</Link>.
      </p>
      <h2>4. Connexion à LinkedIn</h2>
      <p>Chaque titulaire autorise la publication par l’autorisation officielle de LinkedIn et peut la retirer à tout moment. L’usage du service doit respecter les conditions de LinkedIn.</p>
      <h2>5. Contenus du client</h2>
      <p>
        Les contenus fournis ou validés par le client lui appartiennent. <Editeur /> les traite uniquement pour rendre le service. Ils ne servent pas à entraîner des modèles d’IA tiers.
      </p>
      <h2>6. Usages interdits</h2>
      <p>Il est interdit d’utiliser le service pour publier des contenus illicites, trompeurs, haineux ou portant atteinte aux droits d’autrui, ou pour contourner les limites de LinkedIn.</p>
      <h2>7. Disponibilité</h2>
      <p>
        <Editeur /> fait ses meilleurs efforts pour assurer la disponibilité du service, sans engagement de niveau de service chiffré. Les opérations de maintenance sont annoncées dans l’application.
      </p>
      <h2>8. Données personnelles</h2>
      <p>
        Voir la <Link href="/confidentialite">politique de confidentialité</Link> et l’<Link href="/accord-sous-traitance">accord de sous-traitance</Link>, qui s’applique aux données traitées pour le compte du client.
      </p>
      <p>
        Les données sont conservées 90 jours après la fin de l’essai, la fin de l’abonnement ou la suspension pour impayé, puis supprimées après un préavis par e-mail à 30 jours, 7 jours et 1 jour. Une suppression demandée par le client intervient après 30 jours pour une organisation ou un espace, 14 jours pour un compte personnel, et s’annule pendant ce délai.
      </p>
      <h2>9. Droit applicable</h2>
      <p>
        Droit français. À défaut d’accord amiable, tout litige relève de la compétence du <Champ k="tribunal" />.
      </p>
    </LegalPage>
  );
}

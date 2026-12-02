import Link from 'next/link';
import { Champ, Editeur, LegalPage, legalMetadata } from '../legal.tsx';

export const generateMetadata = () => legalMetadata('Conditions générales de vente', 'Prix, paiement, durée, résiliation, responsabilité : les conditions de vente des abonnements Rostra.', '/cgv');

/** SIT-04 : conditions générales de vente (abonnements, décision 0007). Projet à faire relire par un juriste. */
export default function TermsOfSalePage() {
  return (
    <LegalPage title="Conditions générales de vente" updated="23 novembre 2026">
      <h2>1. Objet et clients</h2>
      <p>
        Les présentes conditions s’appliquent à tout abonnement au service Rostra, édité par <Editeur />. Le service est réservé aux professionnels (entreprises, agences, indépendants) agissant dans le cadre de leur activité : en souscrivant, le client le déclare.
      </p>
      <h2>2. Droit de rétractation</h2>
      <p>Le service étant réservé aux professionnels, le droit de rétractation des consommateurs ne s’applique pas, sous réserve des cas prévus à l’article L221-3 du code de la consommation.</p>
      <h2>3. Essai gratuit</h2>
      <p>Essai de 14 jours, sans carte bancaire, limité à 3 comptes LinkedIn et 10 posts rédigés. À la fin de l’essai, la rédaction s’arrête ; les posts déjà validés partent toujours. Sans souscription, les données sont conservées 90 jours après la fin de l’essai, puis supprimées après un préavis par e-mail à 30 jours, 7 jours et 1 jour.</p>
      <h2>4. Prix</h2>
      <p>
        Les prix sont exprimés en euros hors taxes, par compte LinkedIn et par mois ou par an, selon la formule affichée sur la page Tarifs au jour de la souscription. La TVA applicable est ajoutée ; l’autoliquidation s’applique aux clients assujettis d’un autre État membre.
      </p>
      <p>
        Un abonnement couvre au moins un compte. Sont facturés les comptes connectés et en état de publier. Un compte ajouté en cours de période est facturé au prorata. Un compte retiré, mis en pause ou dont la connexion a expiré cesse d’être facturé à la période suivante ; s’il est
        rétabli dans la même période, il n’est pas facturé une seconde fois.
      </p>
      <p>Toute évolution des prix est annoncée par e-mail au moins 30 jours avant l’échéance à laquelle elle s’applique. Le client qui la refuse peut résilier avant cette échéance.</p>
      <h2>5. Paiement</h2>
      <p>
        L’abonnement est payable d’avance, à la souscription puis à chaque échéance, par carte ou prélèvement SEPA, par l’intermédiaire de Stripe. La facture est mise à disposition dans le portail de facturation. Aucun escompte n’est accordé pour paiement anticipé.
      </p>
      <p>
        Tout retard de paiement entraîne de plein droit, sans rappel, des pénalités au taux d’intérêt appliqué par la Banque centrale européenne à son opération de refinancement la plus récente, majoré de 10 points, ainsi qu’une indemnité forfaitaire pour frais de recouvrement de
        40 euros (articles L441-10 et D441-5 du code de commerce).
      </p>
      <h2>6. Quotas et dépassement</h2>
      <p>
        Chaque formule comprend un nombre de posts rédigés par compte et par mois, mis en commun dans l’espace et remis à zéro chaque mois à la date anniversaire. Au plafond, la rédaction s’arrête jusqu’au mois suivant, ou des packs supplémentaires sont achetés, au choix du client. Un
        pack vaut pour l’espace et le mois de quota en cours. Les fonctions et le nombre d’espaces de chaque formule sont indiqués sur la page Tarifs.
      </p>
      <h2>7. Durée et résiliation</h2>
      <p>
        L’abonnement mensuel est sans engagement et se renouvelle chaque mois. L’abonnement annuel est souscrit pour 12 mois, payés d’avance, et se renouvelle chaque année. Le client résilie à tout moment depuis le portail de facturation ; l’abonnement prend fin à l’échéance de la période
        en cours. La période déjà payée n’est pas remboursée, sauf manquement grave de l’éditeur non corrigé dans les 30 jours suivant sa notification.
      </p>
      <p>Les données sont conservées 90 jours après la fin de l’abonnement, puis supprimées après un préavis par e-mail à 30 jours, 7 jours et 1 jour. Une nouvelle souscription avant cette date annule la suppression.</p>
      <h2>8. Impayés</h2>
      <p>
        En cas d’échec de paiement, des relances sont envoyées à J+3 et J+7. À J+14, la rédaction et la publication sont suspendues jusqu’au règlement. Les données sont conservées 90 jours après la suspension, puis supprimées après un préavis par e-mail à 30 jours, 7 jours et 1 jour. Le règlement avant cette date annule la suppression.
      </p>
      <h2>9. Responsabilité</h2>
      <p>
        L’éditeur est tenu d’une obligation de moyens. Les textes proposés par l’IA peuvent contenir des erreurs : le client reste responsable des contenus publiés sous son nom, qu’il les valide lui-même ou qu’il ait activé la publication sans validation.
      </p>
      <p>
        La responsabilité de l’éditeur est limitée aux dommages directs et, tous faits confondus, au montant payé par le client au titre du service pendant les 12 mois précédant le fait générateur. Cette limite ne s’applique ni à la faute lourde ou dolosive, ni aux dommages que la loi
        interdit de limiter.
      </p>
      <h2>10. Données personnelles</h2>
      <p>
        L’<Link href="/accord-sous-traitance">accord de sous-traitance</Link> (article 28 du RGPD) fait partie du contrat et s’applique aux données que le client traite dans le service. Voir aussi la <Link href="/confidentialite">politique de confidentialité</Link>.
      </p>
      <h2>11. Modification des conditions</h2>
      <p>
        Toute modification des présentes conditions est annoncée par e-mail au moins 30 jours avant son entrée en vigueur et s’applique à l’échéance suivante. Le client qui la refuse peut résilier avant cette date.
      </p>
      <h2>12. Droit applicable et litiges</h2>
      <p>
        Les présentes conditions sont soumises au droit français. À défaut d’accord amiable, tout litige relève de la compétence du <Champ k="tribunal" />.
      </p>
    </LegalPage>
  );
}

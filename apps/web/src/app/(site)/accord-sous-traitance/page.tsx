import Link from 'next/link';
import { Champ, Editeur, LegalPage, legalMetadata } from '../legal.tsx';

export const generateMetadata = () =>
  legalMetadata('Accord de sous-traitance', 'Accord de traitement des données personnelles (article 28 du RGPD) entre Rostra et ses clients.', '/accord-sous-traitance');

/** Accord de sous-traitance (RGPD, article 28), annexé aux conditions. Projet à faire relire par un juriste. */
export default function DataProcessingAgreementPage() {
  return (
    <LegalPage title="Accord de sous-traitance" updated="23 novembre 2026">
      <p>
        Le présent accord complète les conditions d’utilisation et de vente. Il s’applique aux données personnelles que l’organisation cliente (le responsable du traitement) confie à <Editeur /> (le sous-traitant) pour utiliser le service Rostra, conformément à l’article 28 du règlement
        (UE) 2016/679 (RGPD).
      </p>

      <h2>1. Objet, nature et finalité</h2>
      <p>Le sous-traitant traite les données pour fournir le service : préparation, rédaction assistée par IA, validation, publication et suivi de posts LinkedIn pour le compte du client et des personnes qu’il invite.</p>

      <h2>2. Durée</h2>
      <p>L’accord s’applique pendant toute la durée d’utilisation du service, puis jusqu’à la suppression ou la restitution des données prévue à l’article 11.</p>

      <h2>3. Données et personnes concernées</h2>
      <ul>
        <li>Personnes concernées : membres de l’organisation, titulaires de comptes LinkedIn, personnes citées dans les contenus fournis par le client.</li>
        <li>Compte : nom, adresse e-mail, rôle, historique de connexion (adresse IP, navigateur).</li>
        <li>LinkedIn : identifiant, nom et photo du profil ou de la page, jetons d’accès chiffrés, statistiques des posts publiés.</li>
        <li>Contenus : ligne éditoriale, posts, corrections, décisions, photos et visuels.</li>
      </ul>
      <p>Le client s’engage à ne pas confier au service de données sensibles au sens de l’article 9 du RGPD.</p>

      <h2>4. Instructions du client</h2>
      <p>
        Le sous-traitant ne traite les données que sur instruction documentée du client. Le contrat, les réglages du service et les actions de ses utilisateurs constituent ces instructions. Si une instruction lui paraît contraire à la réglementation, il en informe le client. S’il est tenu
        par le droit de l’Union ou d’un État membre de procéder à un traitement, il en informe le client au préalable, sauf interdiction légale.
      </p>

      <h2>5. Confidentialité</h2>
      <p>Les personnes autorisées à traiter les données sont soumises à une obligation de confidentialité. Un accès du support à un espace client n’est possible qu’avec l’accord du client, pour une durée limitée, et il est tracé.</p>

      <h2>6. Sécurité</h2>
      <p>Le sous-traitant met en œuvre les mesures prévues à l’article 32 du RGPD, notamment :</p>
      <ul>
        <li>chiffrement au repos des jetons d’accès LinkedIn (AES-256-GCM) ;</li>
        <li>isolation des données de chaque client appliquée dans la base de données ;</li>
        <li>droits d’accès par rôle et double authentification obligatoire pour les propriétaires et les administrateurs ;</li>
        <li>journal d’audit des actions sensibles et sauvegarde quotidienne.</li>
      </ul>

      <h2>7. Sous-traitants ultérieurs</h2>
      <p>
        Le client autorise le recours aux sous-traitants ultérieurs de la <Link href="/sous-traitants">liste publiée</Link>. Tout ajout ou remplacement est annoncé au moins 30 jours à l’avance ; le client peut s’y opposer pour un motif légitime et, à défaut de solution, résilier. Chaque
        sous-traitant ultérieur est tenu d’obligations équivalentes à celles du présent accord, et le sous-traitant reste responsable de leur exécution.
      </p>

      <h2>8. Transferts hors de l’Union européenne</h2>
      <p>Les transferts éventuels sont indiqués dans la liste des sous-traitants et encadrés par un mécanisme du chapitre V du RGPD, notamment les clauses contractuelles types de la Commission européenne.</p>

      <h2>9. Droits des personnes et assistance</h2>
      <p>
        Le sous-traitant aide le client à répondre aux demandes d’exercice des droits. Il lui transmet sans délai toute demande reçue directement. Il l’assiste, compte tenu des informations dont il dispose, pour la sécurité, les analyses d’impact et la consultation préalable de l’autorité de
        contrôle.
      </p>

      <h2>10. Violation de données</h2>
      <p>Le sous-traitant notifie au client toute violation de données personnelles dans les meilleurs délais après en avoir pris connaissance, avec les informations utiles à ses propres obligations de notification.</p>

      <h2>11. Fin du contrat</h2>
      <p>
        Le client peut exporter ses données pendant toute la durée du service et jusqu’à leur suppression. Elles sont conservées 90 jours après la fin de l’essai, la fin de l’abonnement ou la suspension pour impayé, puis supprimées après un préavis par e-mail à 30 jours, 7 jours et 1 jour, sauf obligation légale de conservation (factures : 10 ans). Une suppression demandée par le client intervient après 30 jours pour une organisation ou un espace, 14 jours pour un compte personnel, et s’annule pendant ce délai.
      </p>
      <p>Les copies de sauvegarde s’effacent par rotation, environ 15 jours après la suppression. Les posts déjà publiés restent sur LinkedIn, où leur titulaire peut les retirer.</p>

      <h2>12. Audit</h2>
      <p>Le sous-traitant met à disposition du client les informations nécessaires pour démontrer le respect du présent accord. Le client peut procéder à un audit, moyennant un préavis raisonnable, sans perturber le service ni compromettre la confidentialité des autres clients.</p>

      <h2>13. Contact</h2>
      <p>
        Pour toute question sur le traitement des données : <Champ k="email_rgpd" />.
      </p>
    </LegalPage>
  );
}

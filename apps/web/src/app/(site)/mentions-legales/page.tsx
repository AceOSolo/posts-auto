import { Champ, Editeur, LegalPage, legalMetadata } from '../legal.tsx';

export const generateMetadata = () => legalMetadata('Mentions légales', 'Éditeur, directeur de la publication, hébergeur et propriété intellectuelle du service Rostra.', '/mentions-legales');

/** SIT-04 : mentions légales (LCEN, article 6). Les valeurs viennent du back-office. */
export default function LegalNoticePage() {
  return (
    <LegalPage title="Mentions légales" updated="23 novembre 2026">
      <h2>Éditeur</h2>
      <p>
        Le service Rostra est édité par <Editeur />, <Champ k="forme_juridique" /> au capital de <Champ k="capital_social" />, immatriculée au RCS de <Champ k="rcs_ville" /> sous le numéro <Champ k="siren" />, dont le siège est situé <Champ k="adresse" />. Numéro de TVA
        intracommunautaire : <Champ k="tva" />.
      </p>
      <p>
        Directeur de la publication : <Champ k="directeur_publication" />. Contact : <Champ k="email_contact" />.
      </p>
      <h2>Hébergement</h2>
      <p>
        Le service est hébergé dans l’Union européenne par <Champ k="hebergeur_nom" />, <Champ k="hebergeur_adresse" />, téléphone : <Champ k="hebergeur_telephone" />.
      </p>
      <h2>Propriété intellectuelle</h2>
      <p>
        Les textes, visuels et logiciels du site et du service sont la propriété de <Editeur /> ou de ses concédants. Les contenus créés par les clients dans le service leur appartiennent (voir les conditions d’utilisation).
      </p>
    </LegalPage>
  );
}

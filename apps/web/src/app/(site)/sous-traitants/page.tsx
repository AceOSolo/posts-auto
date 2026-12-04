import type { ReactNode } from 'react';
import { Champ, LegalPage, legalMetadata } from '../legal.tsx';

export const generateMetadata = () => legalMetadata('Sous-traitants', 'Liste des sous-traitants de Rostra, leur rôle et leurs lieux de traitement.', '/sous-traitants');

const ROWS: readonly (readonly [string, ReactNode, string, ReactNode])[] = [
  ['hebergeur', <Champ key="n" k="hebergeur_nom" />, 'Hébergement du service et des données', 'Union européenne'],
  ['anthropic', 'Anthropic (Claude)', 'Rédaction et relecture des textes, contrôle des images', 'États-Unis (clauses contractuelles types, sans entraînement sur les données)'],
  ['higgsfield', 'Higgsfield', 'Génération des images d’illustration, si elle est activée', <Champ key="l" k="lieu_images" />],
  ['openai', 'OpenAI', 'Génération des images d’illustration, si elle est activée', 'États-Unis (clauses contractuelles types)'],
  ['bfl', 'Black Forest Labs', 'Génération des images d’illustration, si elle est activée', 'Union européenne'],
  ['brevo', 'Brevo', 'Envoi des e-mails (liens de connexion, rappels, rapports) et réception des idées envoyées par e-mail', 'Union européenne'],
  ['stripe', 'Stripe', 'Paiement, factures, portail de facturation', 'Union européenne et États-Unis (clauses contractuelles types)'],
  ['linkedin', 'LinkedIn', 'Publication des posts et statistiques, à la demande du titulaire', 'Irlande'],
  ['sso', 'Google, Microsoft', 'Connexion facultative avec un compte Google ou Microsoft', 'Selon le fournisseur'],
  ['canva', 'Canva', 'Création des visuels depuis vos modèles, si vous connectez Canva', <Champ key="l" k="lieu_canva" />],
  ['messagerie', 'Slack, Microsoft Teams', 'Annonces dans le canal d’une équipe, uniquement pour les espaces déjà reliés à cette messagerie', 'Selon le fournisseur'],
  ['webhook', 'Outil d’automatisation du client (Make, Zapier, n8n ou équivalent)', 'Publication par un scénario du client, uniquement pour les comptes déjà configurés ainsi', 'Selon l’outil du client'],
  ['dictee', 'Reconnaissance vocale du navigateur', 'Dictée, si vous l’utilisez (service de Google sous Chrome)', 'Selon le navigateur'],
  ['crm', <Champ key="n" k="suivi_commercial" />, 'Suivi des demandes de démonstration', 'Indiqué avec le nom de l’outil'],
  ['sauvegarde', <Champ key="n" k="sauvegarde" />, 'Copie des sauvegardes hors du serveur principal', 'Indiqué avec le nom du service'],
];

/** SIT-04 : liste des sous-traitants. Les informations propres à l'éditeur viennent du back-office. */
export default function SubprocessorsPage() {
  return (
    <LegalPage title="Sous-traitants" updated="4 décembre 2026">
      <table>
        <thead>
          <tr>
            <th scope="col">Sous-traitant</th>
            <th scope="col">Service</th>
            <th scope="col">Lieu</th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map(([id, name, role, place]) => (
            <tr key={id}>
              <th scope="row">{name}</th>
              <td>{role}</td>
              <td>{place}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </LegalPage>
  );
}

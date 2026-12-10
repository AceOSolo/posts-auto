/**
 * Centre d'aide (chantier M14, docs/cadrage/02-ce-qui-manque.md) : un article court par question
 * réelle. Les chemins citent les libellés exacts du menu et des boutons de l'application.
 */
export interface HelpArticle {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly theme: 'Démarrer' | 'Valider et publier' | 'Régler la rédaction' | 'Compte et abonnement';
  /** Étapes numérotées, s'il y en a. */
  readonly steps?: readonly string[];
  readonly paragraphs: readonly string[];
}

export const HELP_THEMES = ['Démarrer', 'Valider et publier', 'Régler la rédaction', 'Compte et abonnement'] as const;

export const HELP_ARTICLES: readonly HelpArticle[] = [
  {
    slug: 'connecter-son-profil-linkedin',
    title: 'Connecter son profil LinkedIn',
    summary: 'Autoriser Rostra à publier sur votre profil, par la connexion officielle de LinkedIn.',
    theme: 'Démarrer',
    steps: [
      'Ouvrez Équipe › Comptes LinkedIn, puis « Connecter mon profil LinkedIn ».',
      'Identifiez-vous sur LinkedIn si besoin, puis acceptez l’autorisation demandée.',
      'De retour dans Rostra, choisissez ce que vous acceptez : la publication en votre nom et la conservation de votre profil sont nécessaires ; l’usage de vos posts pour améliorer la rédaction est facultatif.',
    ],
    paragraphs: [
      'Chacun connecte son propre profil : un collègue invité reçoit un lien pour le faire lui-même. Rostra ne connaît jamais votre mot de passe LinkedIn.',
      'LinkedIn limite cette autorisation à 60 jours. Rostra vous prévient par e-mail 14 jours, puis 3 jours avant l’échéance : voir « Reconnecter un compte ».',
    ],
  },
  {
    slug: 'connecter-une-page-entreprise',
    title: 'Connecter une page entreprise',
    summary: 'Ajouter la page LinkedIn de votre entreprise, si vous en êtes administrateur.',
    theme: 'Démarrer',
    steps: ['Ouvrez Équipe › Comptes LinkedIn, puis « Connecter des pages ».', 'Identifiez-vous sur LinkedIn avec un compte administrateur de la page.', 'Cochez les pages à ajouter à votre espace.'],
    paragraphs: ['Seul un administrateur de la page sur LinkedIn peut la connecter. Une page ne peut appartenir qu’à un seul espace Rostra à la fois.'],
  },
  {
    slug: 'inviter-un-collegue',
    title: 'Inviter un collègue',
    summary: 'Faire publier vos collaborateurs : chacun reçoit des posts écrits pour lui.',
    theme: 'Démarrer',
    steps: [
      'Ouvrez Équipe › Membres, puis « Inviter une personne ».',
      'Saisissez son adresse e-mail et choisissez son rôle.',
      'Votre collègue reçoit un e-mail : il crée son accès, puis connecte lui-même son profil LinkedIn.',
    ],
    paragraphs: ['Un collègue valide uniquement les posts de son propre profil, sauf si vous lui confiez aussi la validation d’autres comptes.'],
  },
  {
    slug: 'valider-un-post',
    title: 'Valider, corriger ou refuser un post',
    summary: 'Depuis l’e-mail de rappel ou depuis l’Accueil, en quelques secondes.',
    theme: 'Valider et publier',
    paragraphs: [
      'Depuis l’e-mail : le bouton « Valider » ouvre une page qui montre le post ; la validation n’a lieu qu’au clic sur « Confirmer ». Aucune connexion n’est demandée.',
      'Depuis l’Accueil : ouvrez le post. Vous pouvez le valider, corriger le texte puis valider, demander une modification avec une note, le refuser avec un motif, ou changer le créneau.',
      'Une demande de modification ou un refus est repris par Rostra dans l’heure : une nouvelle version vous est proposée. Vos corrections sont retenues pour les posts suivants.',
      'Un post validé peut être retiré tant qu’il n’est pas parti.',
    ],
  },
  {
    slug: 'passage-a-completer',
    title: 'Un passage [À COMPLÉTER] dans un post',
    summary: 'Pourquoi Rostra laisse un passage à compléter, et comment le traiter.',
    theme: 'Valider et publier',
    paragraphs: [
      'Rostra n’invente rien : ni chiffre, ni date, ni nom de client, ni témoignage. Quand une information manque, il écrit à sa place [À COMPLÉTER : ce qu’il faut ajouter], ou [À VÉRIFIER : …] pour une information à confirmer.',
      'Le post ne peut pas être validé tant qu’un de ces passages reste. Remplacez-le par l’information exacte, ou supprimez la phrase, puis validez.',
    ],
  },
  {
    slug: 'post-non-publie',
    title: 'Un post n’a pas été publié',
    summary: 'Ce que fait Rostra quand LinkedIn refuse ou ne répond pas.',
    theme: 'Valider et publier',
    paragraphs: [
      'Quand LinkedIn est momentanément indisponible, Rostra réessaie seul, plusieurs fois, et vous prévient seulement si le problème persiste.',
      'Si la publication a pu aboutir sans que LinkedIn le confirme, le post passe en erreur avec le message « vérifiez sur LinkedIn avant de réessayer » : regardez votre profil avant de relancer, pour éviter un doublon.',
      'Si votre connexion LinkedIn a expiré, les posts du compte attendent : reconnectez le compte et ils repartent.',
    ],
  },
  {
    slug: 'reconnecter-un-compte',
    title: 'Reconnecter un compte LinkedIn',
    summary: 'LinkedIn demande une nouvelle autorisation tous les 60 jours pour un profil.',
    theme: 'Valider et publier',
    steps: ['Ouvrez le lien de l’e-mail de rappel, ou Équipe › Comptes LinkedIn.', 'Choisissez « Reconnecter mon profil » et acceptez l’autorisation sur LinkedIn.'],
    paragraphs: ['Vos posts, réglages et historique sont conservés. Les posts en attente repartent dès la reconnexion.'],
  },
  {
    slug: 'regler-la-ligne-editoriale',
    title: 'Régler la ligne éditoriale',
    summary: 'Positionnement, offres, cibles, ton, formules interdites et règles d’écriture.',
    theme: 'Régler la rédaction',
    paragraphs: [
      'Ouvrez Paramètres › Ligne éditoriale. Chaque rubrique se modifie sur place : positionnement, offres et leur état, cibles, preuves que les posts peuvent citer, ton, formules à ne jamais employer.',
      'Une offre « en préparation » n’est jamais présentée comme disponible. Les règles d’écriture (longueur, hashtags, emojis, liens) s’appliquent à tous les comptes de l’espace.',
      'La voix et les sujets à éviter propres à une personne se règlent sur la fiche de son compte, dans Équipe › Comptes LinkedIn.',
    ],
  },
  {
    slug: 'apprendre-la-voix',
    title: 'Faire écrire Rostra comme vous',
    summary: 'Rostra apprend votre façon d’écrire à partir de vos anciens posts.',
    theme: 'Régler la rédaction',
    steps: [
      'Dans LinkedIn, ouvrez Préférences, puis Confidentialité des données, puis « Obtenir une copie de vos données ». Choisissez l’archive complète, ou au moins les « Partages ».',
      'LinkedIn vous envoie l’archive par e-mail.',
      'Dans Rostra, ouvrez la fiche de votre compte (Équipe › Comptes LinkedIn), puis « Apprendre la voix de ses anciens posts », et déposez le fichier reçu.',
    ],
    paragraphs: [
      'Seul le texte de vos posts est lu, jamais vos messages ni vos relations. Rostra en tire une empreinte de voix que vous pouvez relire, corriger ou faire oublier.',
      'Il faut avoir accepté que vos posts servent à améliorer la rédaction lors de la connexion de votre profil.',
    ],
  },
  {
    slug: 'assistant-ia',
    title: 'Demander un post depuis Claude ou ChatGPT',
    summary: 'Connecter votre assistant IA à Rostra, pour lui dire « prépare un post sur notre salon pour le compte de Jean-Pierre ».',
    theme: 'Régler la rédaction',
    steps: [
      'Dans Claude, ouvrez Paramètres › Connecteurs, puis « Ajouter un connecteur personnalisé ». Dans un autre assistant, cherchez l’ajout d’un connecteur MCP.',
      'Saisissez l’adresse https://rostra.pro/mcp.',
      'L’assistant ouvre Rostra : connectez-vous, choisissez l’espace, puis « Autoriser ».',
    ],
    paragraphs: [
      'L’assistant agit en votre nom, avec vos droits dans l’espace choisi. Il lit les comptes LinkedIn et les posts, demande des posts et propose des idées.',
      'Un post demandé par l’assistant suit le chemin habituel : Rostra le rédige dans l’heure, puis son titulaire le valide. L’assistant ne valide, ne modifie et ne publie jamais un post.',
      'Pour retirer l’accès : Mon compte › Assistants IA connectés, puis « Retirer l’accès ».',
    ],
  },
  {
    slug: 'notifications-sur-le-telephone',
    title: 'Recevoir les notifications sur son téléphone',
    summary: 'Être prévenu d’un post à valider, sans attendre l’e-mail.',
    theme: 'Compte et abonnement',
    steps: [
      'Sur iPhone, ouvrez Rostra dans Safari, touchez Partager, puis « Sur l’écran d’accueil », et ouvrez Rostra depuis son icône.',
      'Ouvrez les notifications (la cloche), puis « Sur cet appareil ».',
      'Touchez « Activer les notifications sur cet appareil » et acceptez.',
    ],
    paragraphs: ['Chaque appareil s’active séparément, et se coupe au même endroit.'],
  },
  {
    slug: 'parrainer-une-entreprise',
    title: 'Parrainer une entreprise',
    summary: 'Un mois offert pour vous et pour l’entreprise parrainée.',
    theme: 'Compte et abonnement',
    paragraphs: [
      'Ouvrez Mon compte › Abonnement : votre lien personnel est dans « Parrainez une entreprise ». Partagez-le.',
      'L’entreprise qui s’inscrit avec ce lien reçoit un mois offert après son premier mois payé, et vous aussi.',
      'Le mois offert est déduit de votre prochaine facture, TVA comprise. Si vous êtes encore en essai, il l’est de votre première facture.',
    ],
  },
  {
    slug: 'resilier-son-abonnement',
    title: 'Résilier son abonnement',
    summary: 'La résiliation prend effet à la fin de la période payée.',
    theme: 'Compte et abonnement',
    steps: ['Ouvrez Mon compte › Abonnement, puis « Résilier l’abonnement ».', 'Indiquez la raison principale.', 'Confirmez dans le portail de paiement.'],
    paragraphs: [
      'Les posts déjà validés partent jusqu’à la fin de la période. Vous pouvez annuler la résiliation à tout moment avant.',
      'Seul le propriétaire de l’organisation peut résilier.',
    ],
  },
  {
    slug: 'contacter-le-support',
    title: 'Contacter le support',
    summary: 'Poser une question ou signaler un problème depuis l’application.',
    theme: 'Compte et abonnement',
    steps: ['Ouvrez Mon compte › Support.', 'Dans « Écrire au support », choisissez le sujet et écrivez votre message.', 'Touchez « Envoyer » : la réponse arrive par e-mail.'],
    paragraphs: [
      'Pour un problème, dites sur quel écran il apparaît et ce que vous avez fait juste avant.',
      'Si votre espace est géré par une agence, le message part à votre agence.',
      'Sur la même page, le propriétaire ou un administrateur peut accorder au support un accès limité dans le temps, pour qu’il voie l’espace comme vous.',
    ],
  },
];

export function helpArticle(slug: string): HelpArticle | null {
  return HELP_ARTICLES.find((a) => a.slug === slug) ?? null;
}

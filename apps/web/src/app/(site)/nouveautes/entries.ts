/**
 * Nouveautés (chantier M14, docs/cadrage/02-ce-qui-manque.md) : ce qui change dans Rostra, daté,
 * le plus récent d'abord. N'entre ici qu'une fonction utilisable par les clients, en production.
 * Les libellés cités sont ceux de l'application.
 */
export interface ReleaseNote {
  /** AAAA-MM-JJ, jour de la mise en ligne. */
  readonly date: string;
  readonly title: string;
  readonly text: string;
  /** Article d'aide ou page du site qui en dit plus. */
  readonly href?: string;
}

export const RELEASE_NOTES: readonly ReleaseNote[] = [
  {
    date: '2026-12-10',
    title: 'Écrire au support depuis l’application',
    text: 'Mon compte › Support : choisissez le sujet, écrivez votre message, la réponse arrive par e-mail. Chaque membre de l’espace y a accès.',
    href: '/aide/contacter-le-support',
  },
  {
    date: '2026-12-09',
    title: 'Demander un post depuis Claude ou ChatGPT',
    text: 'Reliez votre assistant IA à Rostra et demandez-lui un post pour un compte. Rostra le rédige, son titulaire le valide : l’assistant ne publie jamais rien.',
    href: '/aide/assistant-ia',
  },
  {
    date: '2026-12-09',
    title: 'Mettre l’abonnement en pause',
    text: 'De 1 à 3 mois, sans prélèvement. Rien n’est rédigé ni publié pendant la pause, et tout reprend à la date prévue, ou plus tôt avec « Reprendre maintenant ».',
  },
  {
    date: '2026-12-09',
    title: 'Un post d’exemple pour votre entreprise',
    text: 'Donnez l’adresse de votre site : Rostra en tire un post LinkedIn d’exemple, sans créer de compte.',
    href: '/exemple-de-post-linkedin',
  },
  {
    date: '2026-12-04',
    title: 'Rostra écrit avec votre voix',
    text: 'Déposez l’archive de vos posts LinkedIn sur la page « Voix du compte » : Rostra en tire votre façon d’écrire, que vous pouvez relire et corriger.',
    href: '/aide/apprendre-la-voix',
  },
  {
    date: '2026-12-04',
    title: 'Des posts qui ne sonnent pas « IA »',
    text: 'Les tournures typiques des textes écrits par une IA sont repérées et réécrites avant que le post vous arrive.',
  },
  {
    date: '2026-12-04',
    title: 'La question de la semaine',
    text: 'Chaque semaine, une question précise sur votre métier, sur l’Accueil et dans le récapitulatif du lundi. Deux ou trois phrases de réponse, dictées si vous voulez, deviennent une idée de post.',
  },
  {
    date: '2026-12-04',
    title: 'Rostra sur l’écran d’accueil du téléphone',
    text: 'Installez Rostra comme une application et recevez une notification dès qu’un post attend votre validation.',
    href: '/aide/notifications-sur-le-telephone',
  },
  {
    date: '2026-12-04',
    title: 'Des posts en anglais',
    text: 'Chaque compte choisit sa langue de rédaction, français ou anglais, sur la page « Voix et langue des posts ».',
  },
  {
    date: '2026-12-04',
    title: 'Votre régularité sur l’Accueil',
    text: 'Le nombre de semaines d’affilée avec un post publié, les posts publiés et les heures de rédaction évitées.',
  },
  {
    date: '2026-12-04',
    title: 'L’équipe et ses ambassadeurs',
    text: 'Équipe › Membres montre les posts publiés par l’équipe sur le trimestre, et un classement des seuls volontaires.',
  },
  {
    date: '2026-12-04',
    title: 'Les e-mails de vos clients à votre nom',
    text: 'Pour les agences : les clients reçoivent rappels et récapitulatifs sous le nom de l’agence.',
    href: '/agences',
  },
  {
    date: '2026-12-04',
    title: 'Parrainer une entreprise',
    text: 'Un mois offert pour vous et pour l’entreprise parrainée, après son premier mois payé.',
    href: '/aide/parrainer-une-entreprise',
  },
  {
    date: '2026-12-04',
    title: 'Testeur de post LinkedIn',
    text: 'Collez un post : vous voyez ce que lit le lecteur avant « voir plus » sur téléphone, sa longueur et les tournures à revoir.',
    href: '/testeur-post-linkedin',
  },
  {
    date: '2026-12-04',
    title: 'Centre d’aide et état du service',
    text: 'Les réponses aux questions fréquentes, et l’état en direct de l’application, de la publication et de la rédaction.',
    href: '/aide',
  },
  {
    date: '2026-11-23',
    title: 'Journées mondiales suggérées',
    text: 'Créer › Idées › Événements propose les journées à venir qui concernent votre secteur ; un clic les ajoute au planning.',
  },
  {
    date: '2026-11-20',
    title: 'Un post d’exemple dès l’inscription',
    text: 'Avant même de connecter LinkedIn, Rostra lit votre site et vous montre un premier post, dans l’aperçu LinkedIn.',
  },
  {
    date: '2026-11-20',
    title: 'Un article, trois idées de posts',
    text: 'Dans Créer › Idées, collez le lien d’un article : Rostra en tire trois angles de posts différents, ajoutés aux idées.',
  },
];

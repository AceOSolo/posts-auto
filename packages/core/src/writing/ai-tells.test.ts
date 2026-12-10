import { describe, expect, it } from 'vitest';
import { findAiTells } from './ai-tells.ts';

const codes = (text: string, ignoreFrom?: string) => findAiTells(text, ignoreFrom === undefined ? {} : { ignoreFrom }).map((t) => t.code);

describe('tics d’écriture IA (M2)', () => {
  it('formules toutes faites, sans tenir compte des accents ni des apostrophes', () => {
    expect(codes('Dans un monde où tout va vite, la prévention compte.')).toEqual(['stock_phrase']);
    expect(codes('A l\'ere du numerique, nos formations changent.')).toEqual(['stock_phrase']);
    expect(codes('N’hésitez pas à nous contacter.')).toEqual(['stock_phrase']);
    expect(findAiTells('Plongeons dans le sujet.')[0]?.excerpt).toBe('plongeons dans');
  });

  it('opposition « ce n’est pas X, c’est Y », mais pas « ce n’est pas facile mais… »', () => {
    expect(codes('Ce n’est pas un outil. C’est une méthode.')).toEqual(['not_x_but_y']);
    expect(codes('La sécurité, ce n’est pas une contrainte, c’est un investissement.')).toEqual(['not_x_but_y']);
    expect(codes('Il ne s’agit pas de cocher des cases, mais de protéger les équipes.')).toEqual(['not_x_but_y']);
    expect(codes('Ce n’est pas facile mais on y arrive.')).toEqual([]);
    expect(codes('Ce n’est pas la première fois que nous formons cette équipe.')).toEqual([]);
  });

  it('M18 : les mêmes tics en anglais', () => {
    expect(codes('In today’s fast-paced world, safety training matters.')).toEqual(['stock_phrase']);
    expect(codes("Let's dive in: three lessons from the site.")).toEqual(['stock_phrase']);
    expect(findAiTells('We delve into the risk assessment.')[0]?.excerpt).toBe('delve into');
    expect(codes('It’s not a tool. It’s a method.')).toEqual(['not_x_but_y']);
    expect(codes("This isn't about ticking boxes, it's about protecting people.")).toEqual(['not_x_but_y']);
    expect(codes("It's not easy, but it's worth it.")).toEqual([]);
    expect(codes('It was not the first time we trained this team.')).toEqual([]);
    expect(codes('Our new course is out.\n\nThoughts?')).toEqual(['hollow_closing']);
    expect(codes('Our new course is out.\n\nLet me know in the comments 👇')).toEqual(['hollow_closing']);
    expect(codes('The result? Fewer accidents.\nThe secret? Training.\n\nSee you Monday.')).toEqual(['rhetorical_questions']);
  });

  it('tirets cadratins : un seul passe, deux trahissent la machine', () => {
    expect(codes('Une formation — enfin — utile.')).toEqual(['em_dashes']);
    expect(codes('Une formation — utile.')).toEqual([]);
  });

  it('liste à emojis à partir de trois lignes', () => {
    expect(codes('Trois raisons :\n✅ simple\n✅ rapide\n✅ efficace\n\nÀ lundi.')).toEqual(['emoji_list']);
    expect(codes('Trois raisons :\n✅ simple\n✅ rapide\nEt efficace.')).toEqual([]);
  });

  it('questions-réponses en série, pas une question isolée', () => {
    expect(codes('Le résultat ? Deux accidents de moins.\nPourquoi ? Parce que tout le monde a joué le jeu.\n\nMerci à l’équipe.')).toEqual(['rhetorical_questions']);
    expect(codes('Le résultat ? Deux accidents de moins.\n\nMerci à l’équipe.')).toEqual([]);
    expect(codes('Vous connaissez le document unique ?\nIl est obligatoire.\nMerci.')).toEqual([]);
  });

  it('relance générique en dernière ligne, même suivie d’un lien', () => {
    expect(codes('Un retour de chantier.\n\nEt vous, qu’en pensez-vous ?')).toEqual(['hollow_closing']);
    expect(codes('Un retour de chantier.\n\nEt vous ?\n\nhttps://exemple.fr/article')).toEqual(['hollow_closing']);
    expect(codes('Un retour de chantier.\n\nPartagez votre avis en commentaire !')).toEqual(['hollow_closing']);
    expect(codes('Un retour de chantier.\n\nEt vous, comment préparez-vous vos audits ?')).toEqual([]);
  });

  it('un tic déjà présent dans le texte de la personne ne lui est pas reproché', () => {
    const human = 'Notre méthode — simple — marche.\n\nEt vous ?';
    expect(codes('Notre méthode — simple — marche vraiment.\n\nEt vous ?', human)).toEqual([]);
    expect(codes('Dans un monde où tout change — vite — on reste.', human)).toEqual(['stock_phrase']);
  });
});

/**
 * Corpus de la recette R-M2-a, version automatique : posts écrits pour l'essai à la manière d'une
 * IA, et posts écrits à la main dans le style des posts Secutop. La recette réelle refait la mesure
 * sur 30 posts Secutop publiés avant octobre 2026.
 */
const AI_LIKE = [
  'Dans un monde où les risques évoluent sans cesse, la prévention devient un véritable levier de performance.\n\nVoici 3 clés pour réussir.',
  'La sécurité au travail ? Ce n’est pas une contrainte. C’est un investissement.\n\nEt vous, qu’en pensez-vous ?',
  'Le constat ? Trop d’accidents.\nLa solution ? La formation.\nLe résultat ? Des équipes sereines.',
  '🚀 Nouvelle formation SST\n✅ 2 jours\n✅ Certifiante\n✅ Finançable\n\nN’hésitez pas à nous contacter !',
  'Aujourd’hui plus que jamais, former ses équipes est essentiel — et ce n’est qu’un début — pour durer.',
  'Plongeons dans le document unique : bien plus qu’un simple fichier, c’est la colonne vertébrale de votre prévention.',
  'Il ne s’agit pas de remplir un formulaire, mais de protéger des vies.\n\nPartagez votre expérience en commentaire 👇',
  'À l’ère du numérique, la prévention se réinvente. En somme, il est crucial de s’adapter.',
  'Vous êtes-vous déjà demandé pourquoi vos formations ne prennent pas ? La réponse est simple : elles ne parlent pas du terrain.',
  'Imaginez un instant : zéro accident pendant un an. Spoiler alert : c’est possible.',
  'Force est de constater que le secteur est en constante évolution.\n\nEt vous ?',
  'Pourquoi ? Parce que le terrain ne ment pas.\nComment ? En écoutant les équipes.\n\nDites-moi en commentaire.',
];

const HUMAN_LIKE = [
  'Mardi, chantier de Villeurbanne. Huit compagnons formés au travail en hauteur, dont deux qui n’étaient jamais montés sur un échafaudage.\n\nÀ midi, ils montaient seuls. Merci à Karim pour sa patience.',
  'Nous recrutons un formateur SST pour la région lyonnaise. CDI, véhicule, beaucoup de terrain.\n\nL’annonce : https://exemple.fr/emploi',
  'Le document unique doit être mis à jour au moins une fois par an dans les entreprises de 11 salariés et plus.\n\nVous l’avez revu cette année ?',
  'Ce n’est pas la première fois que nous accompagnons un EHPAD, mais celui-ci nous a appris quelque chose : les aides-soignantes de nuit n’ont jamais les formations de jour.\n\nOn a donc fait une session à 22 h.',
  'Retour sur notre webinaire de jeudi : 64 inscrits, 41 présents, et une question qui revient sans cesse sur les vérifications périodiques.\n\nOn en fera un article.',
  'Petite fierté du jour : Secusoft passe la barre des 200 entreprises clientes.\n\nMerci à l’équipe support, qui répond en moins de deux heures.',
  'J’ai longtemps pensé que la prévention se jouait dans les procédures. Vingt ans de terrain m’ont appris qu’elle se joue dans les conversations du matin, autour du café.',
  'Rappel : la formation recyclage SST se fait tous les 24 mois.\n\nSi la vôtre date de 2024, c’est le moment.',
  'Une question d’un client hier : faut-il un plan de prévention pour une intervention de 2 heures ?\n\nOui, dès qu’il y a des risques d’interférence. La durée ne change rien.',
  'Nous serons au salon Préventica à Lyon, stand B42, du 3 au 5 juin. Venez avec vos questions sur le document unique.',
  'Le résultat ? Deux accidents de moins sur l’année, sur le même site.\n\nRien de magique : des causeries de cinq minutes, chaque lundi.',
  'Ce matin, exercice d’évacuation chez un client : 4 minutes 30 pour 120 personnes. L’objectif était 5.\n\nBravo aux guides-files.',
];

/** M18 : même mesure sur des posts en anglais. */
const AI_LIKE_EN = [
  'In today’s fast-paced world, workplace safety is more than just a checklist.\n\nHere are 3 keys to success.',
  'Safety training? It’s not a cost. It’s an investment.\n\nWhat do you think?',
  'The problem? Too many accidents.\nThe fix? Training.\nThe result? Confident teams.',
  'Let’s dive into the risk assessment: a testament to how far prevention has come.',
  'Have you ever wondered why your training does not stick? The answer is simple: it ignores the field.',
  'Unlock the power of daily toolbox talks — and watch your teams grow — one week at a time.',
  'This isn’t about filling in a form, it’s about protecting lives.\n\nShare your thoughts below 👇',
  'Without further ado, here is our new first aid course.\n\nFeel free to reach out!',
];

const HUMAN_LIKE_EN = [
  'Tuesday, Villeurbanne site. Eight workers trained for work at height, two of whom had never climbed scaffolding.\n\nBy noon they were climbing alone. Thanks to Karim for his patience.',
  'We are hiring a first aid trainer in the Lyon area. Permanent contract, company car, lots of field work.\n\nThe job ad: https://exemple.fr/emploi',
  'It was not the first time we worked with a care home, but this one taught us something: night staff never get the daytime courses.\n\nSo we ran a session at 10 pm.',
  'Our webinar on Thursday: 64 sign-ups, 41 attendees, and one question that kept coming back about periodic inspections.\n\nWe will write an article about it.',
  'Quick reminder: first aid refresher training is due every 24 months.\n\nIf yours dates from 2024, now is the time.',
  'This morning, an evacuation drill at a client: 4 minutes 30 for 120 people. The target was 5.\n\nWell done to the fire wardens.',
];

describe('corpus de recette (R-M2-a)', () => {
  it('repère presque tous les textes « IA » et presque aucun texte humain', () => {
    const caught = AI_LIKE.filter((t) => findAiTells(t).length > 0).length;
    const falseAlarms = HUMAN_LIKE.filter((t) => findAiTells(t).length > 0);
    expect(caught).toBeGreaterThanOrEqual(AI_LIKE.length - 1);
    expect(falseAlarms).toEqual([]);
  });

  it('M18 : en anglais aussi', () => {
    expect(AI_LIKE_EN.filter((t) => findAiTells(t).length > 0).length).toBeGreaterThanOrEqual(AI_LIKE_EN.length - 1);
    expect(HUMAN_LIKE_EN.filter((t) => findAiTells(t).length > 0)).toEqual([]);
  });
});

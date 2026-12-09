# Passage aux vraies clés

Le plan ordonné pour passer de la recette (services simulés) à la vente, mis à jour le 24/11/2026 : prix et identité de l'éditeur se saisissent dans le back-office.

Les délais sont des estimations, sauf mention « officiel ». LinkedIn ne publie aucun délai d'examen : une source tierce, non propre à cette API, cite 4 à 8 semaines au mieux, 3 à 4 mois couramment.

## En bref

- **Le délai du lancement, c'est LinkedIn.** Tout le reste tient en deux à trois semaines.
- **Chemin critique : étapes 3, 5, 6, 8, 21, 22, 23.** Chacune attend la précédente.
- **Deux applications LinkedIn, chacune son rôle** (décidé le 04/12/2026) : l'application **de test** existante (266838071) sert au développement en local ; l'application **de production**, neuve, rattachée à la Page SimplX, sert seule à rostra.pro. Aucun client n'étant connecté avant le palier Standard (D3), il n'y a pas d'identifiants de membres à préserver.
- **La question de l'étape 6 passe avant tout dépôt** : un refus de LinkedIn oblige à recréer une application.
- **Le palier Development ne permet pas de vendre** : 500 appels par jour pour toute l'application, 100 par membre (officiel). La vente dépend du palier Standard.

## Décisions du fondateur

| # | Décision | Choix appliqué en attendant | À trancher avant |
| --- | --- | --- | --- |
| D1 | **Statistiques des profils.** LinkedIn limite à 48 h la conservation des données d'activité des membres. Trois options : les afficher à la demande sans les conserver, obtenir un accord écrit pour une durée plus longue, ou y renoncer | **Tranché le 04/12/2026 : afficher à la demande, sans conserver.** `r_member_postAnalytics` est demandée dans la demande d'accès de l'étape 8 et ajoutée aux permissions en même temps que celles des pages. Les chiffres d'un profil sont lus chez LinkedIn à l'ouverture de l'écran, jamais enregistrés. Si LinkedIn autorise par écrit une durée plus longue (question 5 de V-07), un historique pourra s'ajouter sans reconnexion. Lecture en direct développée le 09/12/2026 (M5) : fiche du compte et accueil ; le relevé J+1, J+7, J+30 reste réservé aux pages. Les profils déjà connectés devront se reconnecter pour accorder la permission | Étape 8 |
| D2 | **« Publier sans me demander » (VAL-11).** La politique IA de LinkedIn demande de limiter la publication automatique sans implication de l'utilisateur | **Tranché le 04/12/2026 : retiré** (migration 063, accords retirés ; option supprimée de l'écran, de la page de connexion et des CGU) | — |
| D3 | **Vendre aux profils avant le palier Standard ?** Reconnexion tous les 60 jours et pas de statistiques, ce qui contredit en partie le principe « zéro effort » | Aucune vente ouverte | Étape 11 |
| D4 | **Exports de statistiques de membres** (CSV, PDF) : à relire au regard de la règle LinkedIn « No Transfer/Exporting Member Data » | Sans chiffre de profil en production, ces exports ne contiennent que des données de pages | Étape 22 |

## Éditeur, domaine et hébergement (décidés le 04/12/2026)

- **Éditeur** : SimplX. **Domaine** : `rostra.pro`, pour le site et l'application (`DOMAIN=rostra.pro`, `APP_URL=https://rostra.pro`). Il n'est pas encore déposé : le réserver chez OVHcloud.
- **Hébergement** : VPS OVHcloud à Gravelines (France). **Sauvegardes hors serveur** : OVHcloud Object Storage à Strasbourg, une autre région que le serveur.
- **Adresses** : `contact@rostra.pro` et `rgpd@rostra.pro`, deux redirections gratuites du domaine vers `contact@simplx.fr`. `SALES_EMAIL` et `SUPPORT_EMAIL` = `contact@rostra.pro`.
- **Suivi commercial** : aucun CRM externe au lancement. Les demandes de démonstration restent dans Rostra et arrivent par e-mail (`DEMO_WEBHOOK_URL` vide).

Valeurs à saisir dans le back-office, page « Offre et éditeur » (sources : mentions légales de simplx.fr et registre des entreprises, consultés le 04/12/2026) :

| Champ | Valeur |
| --- | --- |
| Raison sociale | SIMPLX |
| Forme juridique | EURL |
| Capital social | 10 000 € |
| Ville du RCS | Vienne |
| SIREN | 521357392 |
| Numéro de TVA intracommunautaire | FR53521357392 |
| Adresse du siège | Centre d'Affaires Handfield, 6 rue de Copenhague, 38070 Saint-Quentin-Fallavier |
| Directeur de la publication | Jean-Philippe Barret |
| E-mail de contact | contact@rostra.pro |
| E-mail pour les données personnelles | rgpd@rostra.pro |
| Nom de l'hébergeur | OVH SAS (OVHcloud) |
| Adresse de l'hébergeur | 2 rue Kellermann, 59100 Roubaix, France |
| Téléphone de l'hébergeur | +33 9 72 10 10 07 |
| Tribunal compétent | Tribunal de commerce de Vienne |
| Lieu de traitement de Higgsfield (images) | États-Unis |
| Lieu de traitement de Canva | États-Unis (hébergement Amazon Web Services) |
| Outil de suivi commercial (nom et lieu) | Aucun outil externe : demandes conservées dans Rostra (France) |
| Stockage des sauvegardes (nom et lieu) | OVHcloud Object Storage (Strasbourg, France) |

Points pour le juriste : le mécanisme de transfert de Higgsfield vers les États-Unis n'est pas vérifié (politique de confidentialité à lire, contact privacy@higgsfield.ai) ; le lieu de Canva vient de sa liste de sous-traitants datée du 30/04/2025 ; le choix du tribunal est à valider.

## Le plan en 26 étapes

« Critique » : un retard sur cette étape retarde le lancement.

| # | Action | Délai probable | Contrôle de fin |
| --- | --- | --- | --- |
| 1 | Fusionner les correctifs de recette, puis lancer `npm run check` | 1 jour | Vérifications vertes sur `main` |
| 2 | Trancher D1 et D2 | 1 décision | Choix écrits dans ce document |
| **3** | **Critique.** Back-office, page « Offre et éditeur » : renseigner l'identité de l'éditeur (société, TVA, hébergeur, durées), puis faire relire les textes par un juriste et en saisir la date. LinkedIn exige une politique de confidentialité valable | 1 à 2 semaines | Pages légales sans la mention « Projet » |
| 4 | Déposer `rostra.pro`, louer le VPS OVHcloud (Gravelines), déployer ([deploiement.md](./deploiement.md)) | 1 jour | `/sante` répond `{"ok":true}` |
| **5** | **Critique.** Créer l'adresse e-mail professionnelle du domaine et la Page LinkedIn de l'éditeur, avec un super-administrateur | 1 jour | Page en ligne, adresse vérifiée |
| **6** | **Critique.** Poser la question V-07 au support LinkedIn **avant tout dépôt** ([texte prêt](#question-v-07-à-poser-à-linkedin)) | Quelques jours à 2 semaines | Réponse écrite conservée |
| 7 | Application de test (266838071, existante) : « Share on LinkedIn » + « Sign In with OpenID Connect », adresse de retour locale. Elle ne sert qu'en local, jamais sur rostra.pro. Laisser `LINKEDIN_COMMUNITY_API=false` en local | 1 jour | Essai L1 en local : un profil se connecte |
| **8** | **Critique.** Application de production, neuve, rattachée à la Page SimplX, vérifiée par la Page : demander d'abord la Community Management API seule (avec `r_member_postAnalytics`), palier **Development**, selon la réponse de l'étape 6. Une fois l'accès accordé, y ajouter « Share on LinkedIn » et « Sign In with OpenID Connect », adresse de retour `https://rostra.pro/comptes/connecter/retour`, puis `LINKEDIN_COMMUNITY_API=true` sur le serveur | Plusieurs semaines | Les trois produits sur l'application, essais L1 et L2 sur rostra.pro |
| 9 | Anthropic : organisation, crédit, clé, plafond. Palier de départ plafonné à 500 $/mois (officiel) : demander une hausse avant l'ouverture | 1 jour + hausse | Ligne Anthropic ✔ au vérificateur |
| 10 | Brevo : domaine SPF, DKIM, DMARC, expéditeur, offre adaptée au volume | 1 à 2 jours | Ligne Brevo ✔, essai E2 à 9/10 |
| 11 | Stripe : activation du compte, IBAN, SEPA. Trancher D3 | 1 à 3 jours ouvrés | Compte activé |
| 12 | Stripe Tax : siège, immatriculation TVA France, code produit, comportement **hors taxes** | 1 jour | Ligne « Stripe Tax » ✔ |
| 13 | Stripe : produits et prix, portail enregistré, webhook à la version `2026-11-18.endive`, 6 événements | 1 jour | Lignes portail et webhook ✔ |
| 14 | Back-office, page « Offre et éditeur » : prix de chaque formule et de chaque pack, avec l'identifiant Stripe du prix | 1 heure | La page affiche « La vente est ouverte », ligne « prix » ✔ |
| 15 | Facturation électronique : choisir une plateforme agréée. Réception obligatoire depuis le 01/09/2026, émission au 01/09/2027 pour les PME (officiel) | 1 à 3 semaines | Plateforme choisie |
| 16 | Sauvegardes hors serveur (rclone) et essai de restauration | 1 jour | Essai X1 fait |
| 17 | Supervision externe : déclarer `/sante` et `/sante/stockage`, alertes par e-mail ou SMS | 1 heure | Essai X2b : l'alerte arrive |
| 18 | Ouvrir au moins deux comptes API d'images prépayés (Higgsfield, OpenAI, Black Forest Labs), rechargement automatique activé ; régler `IMAGE_MODE` dans l'ordre de secours, les clés et les coûts | 1 jour | Lignes « Images » ✔ |
| 19 | Facultatif : Google (écran de consentement en production) et Microsoft (claims `email`, `xms_edov`, éditeur vérifié) | 1 à 5 jours | Essais O1, O2 |
| 20 | Facultatif : App Canva avec capacités API REST et revue publique (aucun délai publié) | Plusieurs semaines | Essai O3 |
| **21** | **Critique.** Lancer `verifier-integrations --recette`, puis la recette L, A, S, E, O, X en mode test ([recette-integrations.md](./recette-integrations.md)) | 2 à 3 jours | Procès-verbal complet |
| **22** | **Critique.** Palier **Standard** : vidéo de chaque cas d'usage, identifiants de test, formulaire | Plusieurs semaines à 3 mois | Standard accordé |
| **23** | **Critique.** Standard accordé : vérifier les limites relevées, puis ouvrir la vente (D3) ([procédure](#étape-23--ouvrir-après-le-palier-standard)) | Quelques jours | Essais L2, L5, L8 sur une page |
| 24 | Pilote Secutop en réel | 4 semaines | Aucun doublon, aucun post manqué |
| 25 | Test d'intrusion ([test-intrusion.md](./test-intrusion.md)), en parallèle du pilote | 2 à 4 semaines | Rapport traité |
| 26 | Passer Stripe en clés live, lancer `verifier-integrations` **sans** `--recette`, contrôler un vrai paiement puis son remboursement | 1 jour | Tout ✔, paiement remboursé |

## Question V-07 à poser à LinkedIn

**Pourquoi d'abord.** La Community Management API se demande sur une application sans autre produit. Notre application de production doit pourtant recevoir ensuite « Share on LinkedIn » et « Sign In with OpenID Connect », pour la connexion et la publication des membres : aucune documentation trouvée ne confirme que c'est permis. Si la procédure est mauvaise, un refus oblige à recréer une application.

**Où.** [Portail de support développeurs](https://www.linkedin.com/help/linkedin/ask/dsapi). Créer d'abord l'application de production, vide (sans produit), et donner **son** Client ID dans le champ « Application Client ID » : c'est d'elle que parle la question. Conserver la réponse écrite.

> **Subject: Community Management API: correct application setup before we apply**
>
> Hello,
>
> We are SimplX (SIREN 521 357 392, France), publisher of Rostra (rostra.pro), a SaaS that helps organizations prepare LinkedIn posts, which each member or page administrator reviews and approves before publication. We have not submitted any access request yet and want to follow the right process the first time.
>
> Our intended setup:
> - A **production app** (the Client ID given in this request), new, verified by our LinkedIn Page, with no product yet. We would first request the Community Management API on it, alone, as the documentation requires, including `r_member_postAnalytics`.
> - Once access is granted, we would add "Share on LinkedIn" and "Sign In with OpenID Connect" to this same app, so that members sign in and publish on their own profile with it. No member uses our service before that.
> - A separate test app is used only for local development and never in production.
>
> Our questions:
> 1. Once the Community Management API is granted on the production app, may we add "Share on LinkedIn" and "Sign In with OpenID Connect" to it? If yes, is this possible at Development tier, or only after Standard tier is granted?
> 2. If a request is declined, can we apply again with the same app, or must we create a new one?
> 3. The Data Storage Requirements limit Members' Social Activity Data to 48 hours. Does this apply to the aggregate counts returned by `memberCreatorPostAnalytics` for a member's own posts, shown only to that member? If a longer retention is possible, what written confirmation do we need?
>
> Thank you for your help.
>
> Best regards,
> [Prénom Nom de l'expéditeur], SimplX (contact@simplx.fr)

La réponse à la question 3 tranche la décision D1. Si la réponse à la question 1 est « seulement après Standard », les essais L1 et L2 de l'étape 8 se font avec l'application de test, et la vidéo du palier Standard montre la connexion des membres avec elle.

## Détail de certaines étapes

### Étape 8 : activer les pages sur le serveur

`LINKEDIN_COMMUNITY_API` choisit la liste unique des permissions demandées à chaque connexion. LinkedIn invalide les jetons précédents d'une personne quand cette liste change : **ne pas l'activer avant que l'application de production ait reçu la Community Management API**, sinon toute connexion échoue.

1. Vérifier dans le portail LinkedIn que l'application de production liste les trois produits.
2. Mettre `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` (ceux de l'application de production) et `LINKEDIN_COMMUNITY_API=true` dans `.env`, puis `docker compose -f compose.prod.yaml up -d`.
3. Le bouton « Connecter des pages » apparaît. Faire les essais L1 et L2 avec un profil et une page de test.

### Étape 23 : ouvrir après le palier Standard

1. Le palier Standard relève les limites d'appels : aucun réglage à changer dans Rostra.
2. Faire les essais L5 et L8 sur une page, puis ouvrir la vente (D3).

Statistiques des pages : relevées à J+1, J+7 et J+30. La permission `rw_organization_admin` les réserve au rôle **Administrateur** de la page (officiel). Une personne au rôle de contenu peut publier, mais ses statistiques peuvent être refusées : le journal l'indique par `linkedin.statistiques_refusees`.

## À vérifier avec les vrais comptes

Ces points ne peuvent pas être prouvés sans vrai compte. Le code est écrit pour tenir dans les deux cas.

| Id | Point | Ce que fait le code | Essai |
| --- | --- | --- | --- |
| V-01 | Version Stripe d'un compte neuf | Version fixée dans chaque appel | Workbench |
| V-02 | `organizationAcls` : champ `organization` ou `organizationTarget` | Lit les deux | L2 |
| V-03 | Premier commentaire : `w_member_social` suffit-il ? | Essai direct | L6 |
| V-04 | Média encore en traitement à la création du post | Page : attend `AVAILABLE`. Profil : LinkedIn interdit cette lecture à son jeton, court délai. Un refus lié au traitement est réessayé | L4, L5 |
| V-05 | Limite de 3 000 caractères avant ou après échappement | Compte le texte brut. Si LinkedIn refuse, le message demande de raccourcir | L5b |
| V-06 | Images et documents par `/rest/*` avec « Share on LinkedIn » seul | À constater | L3 à L5, dès l'étape 7 |
| V-07 | Ajout de « Share » et « OpenID » après la Community Management API | Question de l'étape 6 | Réponse écrite |
| V-08 | Forme de `email_verified` et `xms_edov` | Accepte `true`, `"true"`, `1`, `"1"`, refuse le reste | O1, O2 |
| V-09 | `max_tokens` avec réflexion activée | À constater | A1 à A3 |
| V-10 | Abonnement SEPA pendant l'encaissement | À constater | S2 |
| V-11 | Exports de statistiques de membres | Voir D4 | Lecture juridique |
| V-12 | Expéditeur Brevo ou domaine authentifié | Le vérificateur accepte les deux | E1 |

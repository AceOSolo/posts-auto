# Passage aux vraies clés

Le plan ordonné pour passer de la recette (services simulés) à la vente, mis à jour le 23/11/2026 après les correctifs de production.

Les délais sont des estimations, sauf mention « officiel ». LinkedIn ne publie aucun délai d'examen : une source tierce, non propre à cette API, cite 4 à 8 semaines au mieux, 3 à 4 mois couramment.

## En bref

- **Le délai du lancement, c'est LinkedIn.** Tout le reste tient en deux à trois semaines.
- **Chemin critique : étapes 3, 5, 6, 8, 21, 22, 23.** Chacune attend la précédente.
- **La question de l'étape 6 passe avant tout dépôt** : un refus de LinkedIn oblige à recréer une application.
- **Le palier Development ne permet pas de vendre** : 500 appels par jour pour toute l'application, 100 par membre (officiel). La vente ouverte des **pages** dépend du palier Standard.
- **Les profils peuvent démarrer dès l'étape 7**, avec deux limites à annoncer ou à accepter : une reconnexion tous les 60 jours (officiel), et pas de statistiques.

## Décisions du fondateur

| # | Décision | Choix appliqué en attendant | À trancher avant |
| --- | --- | --- | --- |
| D1 | **Statistiques des profils.** LinkedIn limite à 48 h la conservation des données d'activité des membres. Trois options : les afficher à la demande sans les conserver, obtenir un accord écrit pour une durée plus longue, ou y renoncer | Permission `r_member_postAnalytics` **non demandée**. Les écrans disent « pas disponibles pour le moment ». Aucun chiffre de profil n'est gardé plus de 48 h. Les statistiques des pages fonctionnent dès l'accès accordé | Étape 8. Ajouter une permission plus tard oblige chaque client à se reconnecter |
| D2 | **« Publier sans me demander » (VAL-11).** La politique IA de LinkedIn demande de limiter la publication automatique sans implication de l'utilisateur. Cette option peut faire refuser le palier Standard | Non modifié par ce lot | Étape 8 |
| D3 | **Vendre aux profils avant le palier Standard ?** Reconnexion tous les 60 jours et pas de statistiques, ce qui contredit en partie le principe « zéro effort » | Aucune vente ouverte | Étape 11 |
| D4 | **Exports de statistiques de membres** (CSV, PDF) : à relire au regard de la règle LinkedIn « No Transfer/Exporting Member Data » | Sans chiffre de profil en production, ces exports ne contiennent que des données de pages | Étape 22 |

## Le plan en 26 étapes

« Critique » : un retard sur cette étape retarde le lancement.

| # | Action | Délai probable | Contrôle de fin |
| --- | --- | --- | --- |
| 1 | Fusionner les correctifs de recette, puis lancer `npm run check` | 1 jour | Vérifications vertes sur `main` |
| 2 | Trancher D1 et D2 | 1 décision | Choix écrits dans ce document |
| **3** | **Critique.** Remplir les 17 champs `<Todo>` des pages légales (société, TVA, hébergeur, durées), puis relecture juridique. LinkedIn exige une politique de confidentialité valable | 1 à 2 semaines | Plus aucun `<Todo>` en ligne |
| 4 | Choisir serveur UE et domaine, déployer ([deploiement.md](./deploiement.md)) | 1 jour | `/sante` répond `{"ok":true}` |
| **5** | **Critique.** Créer l'adresse e-mail professionnelle du domaine et la Page LinkedIn de l'éditeur, avec un super-administrateur | 1 jour | Page en ligne, adresse vérifiée |
| **6** | **Critique.** Poser la question V-07 au support LinkedIn **avant tout dépôt** ([texte prêt](#question-v-07-à-poser-à-linkedin)) | Quelques jours à 2 semaines | Réponse écrite conservée |
| 7 | Application A : « Share on LinkedIn » + « Sign In with OpenID Connect », adresse de retour, vérification par la Page. Laisser `LINKEDIN_COMMUNITY_API=false` | 1 jour | Essai L1 : un profil se connecte |
| **8** | **Critique.** Application B, neuve et sans autre produit : demande Community Management, palier **Development**, selon la réponse de l'étape 6 | Plusieurs semaines | Accès Development accordé |
| 9 | Anthropic : organisation, crédit, clé, plafond. Palier de départ plafonné à 500 $/mois (officiel) : demander une hausse avant l'ouverture | 1 jour + hausse | Ligne Anthropic ✔ au vérificateur |
| 10 | Brevo : domaine SPF, DKIM, DMARC, expéditeur, offre adaptée au volume | 1 à 2 jours | Ligne Brevo ✔, essai E2 à 9/10 |
| 11 | Stripe : activation du compte, IBAN, SEPA. Trancher D3 | 1 à 3 jours ouvrés | Compte activé |
| 12 | Stripe Tax : siège, immatriculation TVA France, code produit, comportement **hors taxes** | 1 jour | Ligne « Stripe Tax » ✔ |
| 13 | Stripe : produits et prix, portail enregistré, webhook à la version `2026-11-18.endive`, 6 événements | 1 jour | Lignes portail et webhook ✔ |
| 14 | Renseigner les prix Stripe **en SQL** : aucun écran ne le permet ([commande](#étape-14--prix-stripe)) | 1 heure | Ligne « prix » ✔ |
| 15 | Facturation électronique : choisir une plateforme agréée. Réception obligatoire depuis le 01/09/2026, émission au 01/09/2027 pour les PME (officiel) | 1 à 3 semaines | Plateforme choisie |
| 16 | Sauvegardes hors serveur (rclone) et essai de restauration | 1 jour | Essai X1 fait |
| 17 | Supervision externe : déclarer `/sante` et `/sante/stockage`, alertes par e-mail ou SMS | 1 heure | Essai X2b : l'alerte arrive |
| 18 | Décider `IMAGE_MODE` ; si Higgsfield : clé et `HIGGSFIELD_COST_USD` | 1 jour | Lignes Higgsfield ✔ |
| 19 | Facultatif : Google (écran de consentement en production) et Microsoft (claims `email`, `xms_edov`, éditeur vérifié) | 1 à 5 jours | Essais O1, O2 |
| 20 | Facultatif : App Canva avec capacités API REST et revue publique (aucun délai publié) | Plusieurs semaines | Essai O3 |
| **21** | **Critique.** Lancer `verifier-integrations --recette`, puis la recette L, A, S, E, O, X en mode test ([recette-integrations.md](./recette-integrations.md)) | 2 à 3 jours | Procès-verbal complet |
| **22** | **Critique.** Palier **Standard** : vidéo de chaque cas d'usage, identifiants de test, formulaire | Plusieurs semaines à 3 mois | Standard accordé |
| **23** | **Critique.** Ajouter la Community Management API à l'application A avec l'identifiant de B, puis activer les pages ([procédure](#étape-23--activer-les-pages)) | Quelques jours | Essais L2, L5, L8 sur une page |
| 24 | Pilote Secutop en réel | 4 semaines | Aucun doublon, aucun post manqué |
| 25 | Test d'intrusion ([test-intrusion.md](./test-intrusion.md)), en parallèle du pilote | 2 à 4 semaines | Rapport traité |
| 26 | Passer Stripe en clés live, lancer `verifier-integrations` **sans** `--recette`, contrôler un vrai paiement puis son remboursement | 1 jour | Tout ✔, paiement remboursé |

## Question V-07 à poser à LinkedIn

**Pourquoi d'abord.** Notre stratégie à deux applications repose sur une FAQ de LinkedIn qui décrit l'ajout d'un produit à une application **Advertising**. Notre application A n'en est pas une. De plus, l'application B n'a pas `openid` ni `profile` pour tourner la vidéo de revue. Si la procédure est mauvaise, un refus oblige à recréer une application.

**Où.** [Portail de support développeurs](https://www.linkedin.com/help/linkedin/ask/dsapi). Conserver la réponse écrite.

> **Subject: Community Management API: correct application setup before we apply**
>
> Hello,
>
> We are a French software company building a SaaS that helps organizations prepare LinkedIn posts, which each member or page administrator reviews and approves before publication. We have not submitted any access request yet and want to follow the right process the first time.
>
> Our intended setup:
> - **App A** (main app): "Share on LinkedIn" and "Sign In with OpenID Connect". Members connect and publish on their own profile.
> - **App B** (new, no other product): used only to request the Community Management API, since the documentation requires a new app with no other product.
> - Once Standard tier is granted on App B, we would ask to add the Community Management API to **App A**, because member identifiers are specific to each app and we must not change them for connected members.
>
> Our questions:
> 1. Is adding the Community Management API to App A, by referencing App B, supported when App A is **not** an Advertising API app? The FAQ we found describes this for Advertising API apps. If not, what is the recommended setup to keep the same member identifiers?
> 2. App B will not have `openid` or `profile`. For the Standard tier screencast, may we demonstrate the member sign-in with App A, or how should App B show it?
> 3. If a request is declined, can we apply again with the same app, or must we create a new one?
> 4. When the Community Management API is added to App A, must members who are already connected grant consent again, and do their existing tokens stay valid until they do?
> 5. The Data Storage Requirements limit Members' Social Activity Data to 48 hours. Does this apply to the aggregate counts returned by `memberCreatorPostAnalytics` for a member's own posts, shown only to that member? If a longer retention is possible, what written confirmation do we need?
>
> Thank you for your help.

La réponse à la question 5 tranche la décision D1.

## Détail de certaines étapes

### Étape 14 : prix Stripe

Remplacer chaque identifiant par celui du prix créé dans Stripe, avec le compte d'administration :

```sh
docker compose -f compose.prod.yaml exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

```sql
select key from plans where active;
select key from quota_pack_offers where active;
update plans set stripe_price_monthly = 'price_…', stripe_price_yearly = 'price_…' where key = '<formule>';
update quota_pack_offers set stripe_price = 'price_…' where key = '<pack>';
```

### Étape 23 : activer les pages

`LINKEDIN_COMMUNITY_API` choisit la liste unique des permissions demandées à chaque connexion. LinkedIn invalide les jetons précédents d'une personne quand cette liste change : **ne pas l'activer avant que l'application A ait reçu le produit**, sinon toute connexion échoue.

1. Vérifier dans le portail LinkedIn que l'application A liste bien la Community Management API.
2. Mettre `LINKEDIN_COMMUNITY_API=true` dans `.env`, puis `docker compose -f compose.prod.yaml up -d`.
3. Le bouton « Connecter des pages » apparaît. Faire l'essai L2 avec une page de test.
4. Prévenir les clients : chacun reconnecte son compte **une fois**. Un profil non reconnecté continue de publier.
5. `verifier-integrations` indique combien de profils restent à reconnecter.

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
| V-07 | Parcours A/B | Question de l'étape 6 | Réponse écrite |
| V-08 | Forme de `email_verified` et `xms_edov` | Accepte `true`, `"true"`, `1`, `"1"`, refuse le reste | O1, O2 |
| V-09 | `max_tokens` avec réflexion activée | À constater | A1 à A3 |
| V-10 | Abonnement SEPA pendant l'encaissement | À constater | S2 |
| V-11 | Exports de statistiques de membres | Voir D4 | Lecture juridique |
| V-12 | Expéditeur Brevo ou domaine authentifié | Le vérificateur accepte les deux | E1 |

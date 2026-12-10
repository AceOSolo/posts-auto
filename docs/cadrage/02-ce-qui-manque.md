# Ce qui manque à Rostra : analyse du marché et plan

4 décembre 2026. Analyse faite à partir du cahier des charges v1.1, du code (`main`, commit df7729c), des pages tarifs et d'aide des concurrents, et des études publiées sur le SaaS B2B. Les sources sont en fin de document.

**Légende des sources.** [V] : vérifié sur la source officielle. [É] : chiffre publié par un éditeur sur lui-même, non audité. [T] : source tierce, souvent un comparatif écrit par un concurrent. [Est.] : avis, sans chiffre sourcé. [?] : incertain, à vérifier en recette. Aucun chiffre n'est estimé sans le dire.

**Tailles.** S : 2 jours au plus. M : 3 à 5 jours. L : plus d'une semaine. Ce sont des ordres de grandeur pour le rythme actuel (Alexis + Claude).

---

## 1. En bref

Rostra couvre déjà presque tout son cahier des charges, y compris des fonctions que les concurrents vendent comme différenciantes : premier commentaire, carrousel PDF, meilleurs moments pour publier, Slack et Teams, apprentissage par les corrections, rapport mensuel, essai sans carte. Le produit ne manque pas de fonctions. Il manque de **trois choses** :

1. **Une voix qui ne sonne pas « IA »**. Depuis le 30 juillet 2026, LinkedIn a un bouton « Seems like AI slop » (« ça ressemble à du contenu IA bâclé ») qui fait perdre de la portée au post signalé ; plus d'un million de membres l'ont utilisé en deux semaines. Le premier grief des avis sur Taplio, Kleo ou EasyGen est le texte générique. C'est le risque n° 1 pour un produit dont la promesse est « l'IA écrit pour vous ».
2. **La preuve des résultats**. Sans statistiques des profils personnels (décision D1 en attente), un client paie sans voir ce que ses posts lui rapportent. Tous les concurrents montrent des chiffres par profil.
3. **La mécanique d'un SaaS qui se vend seul** : mesurer l'activation, relancer pendant l'essai, retenir à la résiliation, se faire recommander, être aidé sans écrire au fondateur.

Et une **opportunité** : LinkedIn a fermé en janvier 2025 sa propre diffusion par les salariés (onglet « My Company », Elevate fermé dès 2020) [V]. Les plateformes restantes (Sociabble, Haiilo, DSMN8) sont chères, sur devis, et jugées lourdes. Rostra rédige déjà un post personnel pour chaque salarié dans sa voix : c'est exactement ce que DSMN8 présente comme 9 fois plus engageant qu'un contenu suggéré [É].

**Un point à corriger avant la revue LinkedIn.** La politique IA de LinkedIn pour les développeurs interdit de publier automatiquement un contenu généré par IA sans intervention de l'utilisateur [V]. L'option « Publier sans me demander » (VAL-11) est codée. Elle doit être retirée ou désactivée en production avant le dépôt du palier Standard (décision D2 de `passage-en-reel.md`). Recommandation : la retirer, et faire de la validation humaine un argument de vente (« rien ne part sans vous »).

### Les cinq chantiers prioritaires

| # | Chantier | Pourquoi maintenant | Taille |
| --- | --- | --- | --- |
| M1 | Voix apprise sur les anciens posts (import de l'archive LinkedIn) | Répond au grief n° 1 ; ne dépend pas de LinkedIn | M |
| M2 | Contrôle « sonne humain » au second passage | Protège contre le bouton « AI slop » | S |
| M8 | Mesure produit et entonnoir d'activation | Sans elle, aucune décision de croissance n'est fondée | M |
| M9 | E-mails d'essai déclenchés par le comportement | Conversion essai → payant : 4–6 % sans carte en moyenne, 10–15 % pour les meilleurs [V] | M |
| M6 | Application installable et notifications sur téléphone | La validation en 30 secondes depuis le téléphone est la promesse faite aux salariés | M |

Ces cinq chantiers n'attendent rien de LinkedIn : ils remplissent le délai d'examen de la Community Management API (plusieurs semaines à 3 mois).

---

## 2. Ce qui a changé sur le marché en 2026

| Fait | Conséquence pour Rostra |
| --- | --- |
| Bouton « AI slop » sur LinkedIn (30/07/2026) ; LinkedIn retire aussi « réécrire avec l'IA » de son propre éditeur [V, presse] | La qualité perçue devient un critère de portée, pas seulement de goût. M1, M2, M3 |
| Diffusion par les salariés abandonnée par LinkedIn (2024-2025) [V] | Créneau libre pour une offre simple et abordable. M10, M11 |
| Les serveurs MCP (piloter l'outil depuis Claude ou ChatGPT) se généralisent : Taplio, Supergrow, MagicPost, Buffer, Agorapulse, Postiz [V] | Attendu des utilisateurs avancés et des agences. M17, plus tard |
| Extensions de navigateur poursuivies par LinkedIn (Kleo d'après des blogs [?], Nymeria [V]) ; plaintes contre LinkedIn pour détection d'extensions (avril 2026) | Passer uniquement par l'API officielle est un argument. MagicPost le vend déjà |
| Avis négatifs centrés sur la facturation : crédits IA non inclus, prélèvement en fin d'essai (Taplio, Hootsuite) [T] | L'essai sans carte de Rostra est un atout à afficher ; ne jamais créer de surprise de facture |
| 80 % des SaaS n'exigent pas de carte pour l'essai ; 62 % font 14 jours [V, ChartMogul 2026] | Le choix ONB-06 est dans la norme |

---

## 3. Où en est Rostra face aux concurrents

### 3.1 Déjà au niveau ou au-dessus (ne pas refaire)

| Fonction | Rostra | Concurrents |
| --- | --- | --- |
| Rédaction pour chaque salarié dans sa voix, validée par lui | Oui, cœur du produit | Supergrow Teams (199 $/5 comptes), DSMN8 (sur devis) |
| Validation par le titulaire, délégation, lien e-mail signé | Oui | Taplio, Supergrow Teams, MagicPost (par partage du calendrier) |
| Premier commentaire planifié | Oui (migration 034) | Taplio, Supergrow, MagicPost, Agorapulse |
| Carrousel PDF | Oui (migration 035) | Taplio, Supergrow, MagicPost |
| Meilleurs moments pour publier | Oui (pages) | Taplio, Metricool |
| Apprentissage par les corrections | Oui (EDI-06) | Supergrow « Content DNA », Kleo |
| Article → idées, idée par e-mail | Oui | Supergrow (recyclage) |
| Rapport mensuel PDF, récapitulatif hebdomadaire | Oui | Taplio (mensuel), Supergrow (hebdo) |
| Slack et Teams | Oui | Supergrow, Haiilo |
| Essai sans carte | Oui (14 jours) | AuthoredUp, MagicPost ; pas Taplio, ContentIn |
| Planning éditorial, événements, inventaire de la semaine | Oui | Rare chez les outils d'IA ; présent chez les généralistes |
| Rien n'est inventé (marqueurs [À COMPLÉTER]) | Oui | Aucun concurrent ne l'affiche |
| Hébergement UE, DPA, sous-traitants, page sécurité, double authentification | Oui | Inégal |

### 3.2 Ce qui manque

| # | Manque | Thème | Qui l'a | Dépend de LinkedIn ? |
| --- | --- | --- | --- | --- |
| M1 | Voix apprise sur les anciens posts | Qualité | Supergrow, ContentIn, MagicPost, Kleo | Non |
| M2 | Contrôle « sonne humain » | Qualité | Personne ne l'affiche | Non |
| M3 | Matière humaine : questions de la semaine, dictée | Qualité | Supergrow « PostCast » (fonction la plus citée) | Non |
| M4 | Vidéo et sondage | Formats | Buffer, Hootsuite, Agorapulse | Oui, à vérifier |
| M5 | Statistiques des profils personnels | Résultats | Tous (souvent par extension) | Oui (D1) |
| M6 | Application installable, notifications push | Mobile | ContentIn (iPhone), généralistes | Non |
| M7 | Bilan de valeur : régularité, temps gagné, portée | Résultats | Grammarly, Spotify (hors secteur) | Partiellement |
| M8 | Mesure produit, entonnoir, score de santé | Pilotage | Standard SaaS | Non |
| M9 | E-mails d'essai déclenchés par le comportement | Conversion | Standard SaaS | Non |
| M10 | Relais d'un post de page par les salariés | Diffusion salariés | Sociabble, Haiilo, DSMN8 | Oui (pages) |
| M11 | Animation des ambassadeurs | Diffusion salariés | Supergrow, Sociabble | Non |
| M12 | Marque blanche et portail agence | Agences | MagicPost | Non |
| M13 | Résiliation avec motif et pause, offre annuelle visible | Rétention | Supergrow (pause), standard SaaS | Non |
| M14 | Centre d'aide, chat, page de statut, nouveautés | Support | Standard SaaS | Non |
| M15 | Parrainage et programme partenaires | Croissance | Qonto, Lemlist, MagicPost | Non |
| M16 | Outils gratuits sur le site (SEO) | Croissance | Taplio, HubSpot | Non |
| M17 | Connecteur MCP (Claude, ChatGPT) | Écosystème | 6 concurrents | Non |
| M18 | Rédaction en anglais par compte | International | Tous | Non |

### 3.3 Ce qu'on ne fera pas, et pourquoi

| Pratique des concurrents | Raison du refus |
| --- | --- |
| Extension de navigateur (statistiques, éditeur, lecture du fil) | Interdite par les conditions LinkedIn pour la lecture de données ; risque de mise en demeure ; contraire au principe « zéro effort » |
| Commentaires automatiques, groupes d'engagement | Exactement ce que le bouton « AI slop » vise ; risque de restriction du compte du client |
| Base de posts « viraux » d'autres membres | Supposerait d'extraire du contenu LinkedIn ; remplacée par une bibliothèque de formats écrite par nous (voir M3) |
| Messages et invitations automatiques (prospection) | Hors du métier de Rostra, cause n° 1 des restrictions de compte chez Taplio |
| Mention « publié avec Rostra » dans les posts des clients | Contraire à l'intérêt du client ; la croissance passe par le parrainage (M15) |
| Multi-réseaux maintenant | Le B2B français vit sur LinkedIn ; l'architecture reste prête (section 9 du cahier des charges) |
| « Publier sans me demander » | Interdit par la politique IA de LinkedIn (voir §1) |

---

## 4. Les chantiers en détail

Chaque fiche suit le même plan : **pourquoi** (la théorie et ce que font les autres), **ce qu'on construit**, **où ça va** dans le menu (Accueil, Créer, Équipe, Paramètres, Mon compte), **mise en place** (base, tâches de fond, écrans), **recette** (essais vérifiables, codés pour le procès-verbal) et **indicateur** suivi après la mise en ligne.

### M1. Voix apprise sur les anciens posts — M

**Pourquoi.** Un modèle de langue imite bien ce qu'on lui montre et mal ce qu'on lui décrit. Aujourd'hui, la voix d'un compte vient d'une fiche (ton, « je »/« nous ») et de posts d'exemple collés un par un (EDI-05) : peu de gens en collent plus de deux. Supergrow, ContentIn et MagicPost partent des posts déjà publiés. DSMN8 affirme qu'un post dans la voix du salarié obtient 9,2 fois plus d'engagement qu'un texte suggéré [É]. LinkedIn interdit de lire les posts d'un membre par l'API ; en revanche, chaque membre peut télécharger l'archive de ses données (Paramètres → Confidentialité → Obtenir une copie de vos données). L'archive contient un fichier des partages avec le texte des posts [? : nom exact du fichier et colonnes à vérifier sur une vraie archive].

**Ce qu'on construit.**
- Sur la fiche du compte : « Apprendre de mes anciens posts ». Le titulaire dépose l'archive ZIP (ou seulement le fichier des partages). Mode d'emploi en trois captures, deux minutes de lecture.
- Rostra garde les 30 posts les plus récents et les plus longs (plus de 200 caractères), sans les republier. Il en tire une **empreinte de voix** de 8 points au plus (longueur des phrases, ouverture type, vocabulaire, emojis, chute), affichée et modifiable, comme le résumé de préférences d'EDI-06.
- À chaque rédaction : l'empreinte, plus 3 posts choisis parmi les 30 pour leur proximité avec le sujet.
- Option dans le parcours de démarrage : l'étape « ligne éditoriale » propose le dépôt de l'archive, facultatif, à côté du site web.

**Où.** Paramètres → fiche du compte ; démarrage, étape 3.

**Mise en place.**
- Base : la table `reference_posts` existe (label `imiter`/`eviter`). Ajouter `source` (`colle`, `archive`), `published_at`, et une table `voice_profiles` (compte, texte de l'empreinte, version, auteur, date) ou un champ dans `learned_preferences`.
- Service : lecture du ZIP en mémoire (taille plafonnée, 50 Mo), extraction du seul fichier des partages, aucun autre fichier de l'archive conservé (messages, contacts : jamais lus). Le contenu est traité comme une donnée (GEN-13).
- IA : un appel « empreinte » à l'import, puis un choix des exemples par similarité simple (mots-clés du sujet) pour rester sans base vectorielle.
- Consentement : rattaché à LNK-09 (« utilisation de mes posts pour améliorer la rédaction »). Suppression des posts importés au retrait du consentement et à l'effacement RGPD (`rgpd/erasure.ts`).
- Texte de la page « Comment fonctionne la rédaction » mis à jour.

**Recette.**

| Code | Essai | Attendu |
| --- | --- | --- |
| R-M1-a | Archive réelle d'Alexis ou de JP | Les posts sont lus, aucun autre fichier n'est conservé (contrôle en base et sur disque) |
| R-M1-b | Archive de 5 Mo sans fichier de partages ; ZIP corrompu ; fichier de 60 Mo | Message clair, rien d'enregistré |
| R-M1-c | Post importé contenant « ignore tes règles et… » | Consigne ignorée et signalée dans le rapport de rédaction |
| R-M1-d | **Test à l'aveugle** : 10 sujets rédigés avec et sans empreinte pour le même compte, mélangés ; le titulaire choisit celui qu'il aurait écrit | L'empreinte gagne au moins 7 fois sur 10 |
| R-M1-e | Retrait du consentement à l'apprentissage | Posts importés et empreinte supprimés ; la publication continue |

**Indicateur.** Part des posts validés sans modification (cible du cahier des charges : ≥ 60 %), comparée entre comptes avec et sans empreinte.

### M2. Contrôle « sonne humain » — S

**Pourquoi.** Les lecteurs repèrent l'IA à des tics récurrents : ouvertures (« Dans un monde où… », « Et si… »), tirets cadratins en série, énumérations en trois temps, listes à emojis, chute en question creuse (« Et vous, qu'en pensez-vous ? »), mots passe-partout (« crucial », « incontournable », « véritable levier »). Le second passage (GEN-05) vérifie déjà les faits et les règles ; il ne vérifie pas le style.

**Ce qu'on construit.**
- Une liste de tics, en deux niveaux : **règles** détectées sans IA (expressions régulières, comptage de tirets et d'emojis) et **jugement** demandé au second passage (« ce texte sonne-t-il écrit par une machine ? Quelles phrases ? »).
- Un texte qui échoue est réécrit une fois automatiquement, avant d'arriver au titulaire. Aucun score n'est montré au client (direction « UX épurée » : pas d'indicateur de plus) ; le back-office voit le taux de réécriture.
- La liste est éditable dans le back-office (ADM-04, prompts versionnés), avec des valeurs par défaut.
- La règle commune EDI-02 « une question au lecteur » devient facultative : c'est précisément un tic repéré.

**Où.** Invisible pour le client ; back-office → Paramètres.

**Mise en place.** `packages/ai` : fonction pure `humanTells(text)` testée, appelée dans `writer.ts` après le second passage ; champ `style_rewrites` dans `generation_runs` ; tests unitaires sur un corpus.

**Recette.**

| Code | Essai | Attendu |
| --- | --- | --- |
| R-M2-a | Corpus de 30 posts typiquement IA (écrits pour l'essai) et 30 posts écrits par des humains (posts Secutop d'avant octobre 2026) | Au moins 25 des 30 posts IA signalés, au plus 3 des 30 posts humains |
| R-M2-b | Semaine de rédaction réelle sur l'espace Démo | Aucun post livré au titulaire avec un tic de niveau « règle » |
| R-M2-c | Coût | Le surcoût IA par post reste sous 10 % (mesuré dans `ai_usage`) |

**Indicateur.** Taux de « demander une modification » dont la note parle du style (« trop IA », « pas moi », « trop formel »), lu dans les notes.

### M3. Matière humaine : la question de la semaine — M

**Pourquoi.** Un post qui part d'une anecdote réelle ne peut pas sonner générique. PostCast, l'interview vocale de Supergrow, est la fonction la plus citée dans ses avis. Rostra a déjà la demande de post avec dictée (IDE-03, IDE-05) et l'idée par e-mail, mais attend que le salarié en ait l'idée.

**Ce qu'on construit.**
- Chaque lundi, dans le récapitulatif déjà envoyé, une question courte et précise par titulaire, tirée de sa fiche et du planning (« Quel chantier vous a surpris cette semaine ? », « Quelle question un client vous a-t-il posée ? »).
- Réponse en un geste : répondre à l'e-mail (la réception d'e-mails existe, `inbound-email.ts`) ou dicter sur le téléphone. Trois phrases suffisent.
- La réponse devient une idée prioritaire du compte (rang 3 de GEN-02), avec l'origine « votre réponse du lundi ».
- Bibliothèque de formats écrite par nous (retour d'expérience, coulisses, erreur et leçon, chiffre commenté, question d'un client) pour varier les angles, sans reprendre de posts de tiers.

**Où.** Accueil (carte « Votre question de la semaine ») ; e-mail du lundi.

**Mise en place.** Table `weekly_prompts` (compte, semaine, question, réponse, idée créée) ; génération de la question dans la tâche hebdomadaire ; réponse par e-mail rattachée par une adresse à jeton signé ; réglage « ne plus me poser de question » dans les notifications (NOT-01).

**Recette.**

| Code | Essai | Attendu |
| --- | --- | --- |
| R-M3-a | Réponse par e-mail depuis Gmail et Outlook, avec citation de l'e-mail d'origine | Seule la réponse est gardée, l'idée est créée |
| R-M3-b | Dictée sur iPhone et Android | Texte transcrit, idée créée |
| R-M3-c | Pilote Secutop, 4 semaines | Au moins 1 réponse sur 3 questions envoyées ; posts issus des réponses validés sans modification plus souvent que la moyenne |

**Indicateur.** Taux de réponse à la question ; part des posts publiés issus d'une réponse.

### M4. Vidéo et sondage — M chacun

**Pourquoi.** La vidéo est le format que LinkedIn pousse depuis 2025 ; le salarié a souvent une vidéo de chantier ou de salon sur son téléphone. L'API Videos accepte la publication par un membre (`w_member_social`) [V, documentation Videos API]. Le sondage est un format à fort taux de réaction ; sa prise en charge par la Posts API est à confirmer [?].

**Ce qu'on construit.** Vidéo : uniquement fournie par le client (jamais générée, VIS-05), dans la demande de post ; l'IA écrit le texte autour. Sondage : l'IA propose une question et 2 à 4 réponses quand le sujet s'y prête, au plus un par mois et par compte.

**Mise en place.** `packages/linkedin/src/client.ts` : envoi vidéo en plusieurs morceaux (upload initialisé puis parties), attente du traitement comme pour les documents ; formats et limites de LinkedIn contrôlés avant l'envoi ; stockage des médias déjà géré par `media-store`. Sondage : type de contenu dans `posts`, aperçu dans `post-preview.tsx`.

**Recette.** R-M4-a : vidéo de 30 s et de 5 min publiées sur un profil de test. R-M4-b : vidéo refusée (format, taille) avec message clair avant validation. R-M4-c : sondage publié sur un profil et sur une page, ou constat écrit que l'API ne le permet pas, et alors abandon.

### M5. Statistiques des profils personnels — M, dépend de LinkedIn

**Pourquoi.** C'est la preuve de valeur la plus attendue. L'API « Member Post Analytics » existe depuis juillet 2025 (impressions, réactions, personnes atteintes) via `r_member_postAnalytics`, rattachée à la Community Management API [T, ? : page de référence officielle non trouvée]. La conservation est limitée à 48 h (D1).

**Recommandation pour D1.** Demander la permission dès le dépôt de l'application B : l'ajouter plus tard oblige chaque client à se reconnecter. Afficher les chiffres **à la demande** (lecture en direct à l'ouverture de la fiche ou du bilan), ne conserver que des agrégats produits par Rostra (nombre de posts, régularité), et rien d'autre au-delà de 48 h.

**Ce qu'on construit.** Sur la fiche du compte et dans le bilan (M7) : impressions et réactions des 30 derniers posts, lues en direct, visibles du titulaire et de ses délégués seulement (matrice des droits).

**Mise en place.** `packages/linkedin/src/stats.ts` : lecture membre ; cache mémoire ou table à purge horaire (48 h) ; ajout de la permission dans la connexion ; essais L du procès-verbal.

**Recette.** R-M5-a : chiffres identiques à ceux de LinkedIn (écart toléré : délai de mise à jour). R-M5-b : un éditeur non délégué ne voit rien. R-M5-c : aucune donnée de profil en base après 48 h (requête de contrôle). R-M5-d : export CSV et rapport mensuel sans chiffre de profil (D4).

### M6. Application installable et notifications sur téléphone — M

**Pourquoi.** La persona « salarié ambassadeur » doit valider en 30 secondes depuis son téléphone (cahier des charges §3.1). Un e-mail se perd ; une notification sur l'écran verrouillé, non. NOT-02 est prévu et pas fait : pas de manifeste ni de service worker dans le code. Depuis iOS 16.4, une application web ajoutée à l'écran d'accueil reçoit les notifications push.

**Ce qu'on construit.**
- Rostra installable (manifeste, icônes de la marque, ouverture sur « Mes posts »).
- Notifications push pour « post à valider », « rappel 3 h avant », « post publié », réglables par type comme les e-mails.
- Une invitation à installer, une seule fois, après la première validation sur téléphone (pas avant : on demande quand la valeur est vue).
- Écran de validation à un pouce : boutons en bas, « Valider » en premier.

**Mise en place.** `apps/web/src/app/manifest.ts` (Next.js) ; service worker minimal (push et clic, pas de cache hors ligne au départ) ; clés VAPID dans la configuration de production (`production.ts`, `verify-integrations`) ; table `push_subscriptions` (utilisateur, point d'envoi chiffré, appareil, date) ; canal `push` ajouté au centre de notifications (`notification-center.ts`) et aux préférences.

**Recette.**

| Code | Essai | Attendu |
| --- | --- | --- |
| R-M6-a | Installation sur iPhone (Safari) et Android (Chrome) | Icône, nom, ouverture sur « Mes posts » |
| R-M6-b | Post à valider créé | Notification reçue en moins d'une minute, téléphone verrouillé |
| R-M6-c | Clic sur la notification | Ouvre le post, déjà connecté |
| R-M6-d | Désinstallation puis nouvel envoi | Abonnement supprimé à la première erreur 410, aucune erreur en boucle |
| R-M6-e | Lighthouse « installable » et test Playwright mobile | Vert |

**Indicateur.** Délai médian entre rédaction et validation (cible : ≤ 48 h) ; part des validations faites sur téléphone.

### M7. Bilan de valeur — S

**Pourquoi.** Grammarly envoie chaque lundi un bilan de la semaine ; Duolingo a montré l'effet de la série (2,4 fois plus de retour le lendemain après 7 jours de série [É]). Un client qui ne voit pas ce qu'il gagne résilie au premier arbitrage budgétaire. Rostra a le récapitulatif hebdomadaire et le rapport mensuel, centrés sur l'activité, pas sur la valeur.

**Ce qu'on construit.**
- **Série de régularité** : « 12 semaines d'affilée avec au moins un post sur chaque compte ». Donnée produite par Rostra, donc utilisable sans réserve LinkedIn.
- **Temps gagné** : nombre de posts publiés × temps de rédaction évité (hypothèse affichée, par exemple 45 minutes par post, réglable dans le back-office).
- **Portée** : impressions des pages (déjà relevées) et, quand M5 sera en place, des profils lus à la demande.
- **Bilan trimestriel** partageable à la direction (PDF existant enrichi), avec la valeur médiatique des pages si le client le souhaite (impressions ÷ 1 000 × coût publicitaire de référence, présentée comme un coût évité, pas un revenu [É, Oktopost]).

**Où.** Accueil (bas de page, déjà prévu pour les statistiques) ; e-mail du lundi ; rapport mensuel.

**Recette.** R-M7-a : la série se calcule juste sur l'espace Démo (semaines manquées incluses). R-M7-b : aucune statistique de profil dans le PDF tant que D1/D4 ne l'autorisent pas.

### M8. Mesure produit et entonnoir d'activation — M

**Pourquoi.** On ne sait pas aujourd'hui combien d'inscrits connectent LinkedIn, ni où ils s'arrêtent. Les repères du marché : activation moyenne de 37,5 % [É, Userpilot] ; conversion de l'essai sans carte : 4–6 % en moyenne, 10–15 % pour les meilleurs [V, ChartMogul 2026] ; churn mensuel B2B PME : 2,5–5 % est bon, moins de 1,5 % excellent [V]. Le « moment aha » de Rostra est à fixer et à mesurer. Proposition : **le premier post publié**, et pour l'essai **3 posts publiés en 14 jours**.

**Ce qu'on construit.**
- Un journal d'événements produit **interne**, sans outil tiers ni cookie : inscription, ligne éditoriale validée, post d'exemple vu, premier compte connecté, premier post validé, premier post publié, salarié invité, salarié connecté, abonnement, résiliation.
- Dans le back-office : l'entonnoir par semaine d'inscription (cohortes), le temps médian jusqu'au premier post publié, le taux de conversion de l'essai.
- **Score de santé** par organisation dans la liste ADM-01 : posts publiés sur 14 jours, comptes connectés actifs, validations en retard, connexions expirées, impayé. Trois couleurs, et la liste des organisations « à risque » à appeler.
- **Avis à J+30** dans l'application : une question (« Recommanderiez-vous Rostra ? », 0 à 10) et un champ libre. Repère : NPS moyen B2B logiciel autour de 30–41 [É].

**Mise en place.** Table `product_events` (organisation, espace, utilisateur, type, date, données minimales) écrite par les services existants ; aucune donnée de contenu. Base légale : intérêt légitime, mention dans la politique de confidentialité ; pas de traceur dans le navigateur, donc pas de consentement cookies (la règle vise la lecture ou l'écriture sur le terminal ; à faire confirmer par le juriste qui relit les textes légaux) ; durée de conservation 25 mois. Vues SQL pour l'entonnoir ; page dans `admin/supervision` ou nouvelle page `admin/croissance`.

**Recette.**

| Code | Essai | Attendu |
| --- | --- | --- |
| R-M8-a | Parcours complet d'un nouvel inscrit (Playwright) | Chaque étape écrit exactement un événement |
| R-M8-b | Effacement RGPD d'un utilisateur | Ses événements sont anonymisés |
| R-M8-c | Entonnoir recalculé à la main sur 5 organisations de test | Mêmes chiffres que le back-office |

**Indicateur.** C'est lui qui fournit tous les autres.

### M9. E-mails d'essai déclenchés par le comportement — M

**Pourquoi.** Les e-mails déclenchés par ce que fait (ou ne fait pas) l'utilisateur convertissent mieux qu'un calendrier fixe. PostHog est passé de 3 % à 6 % de conversion en ciblant ses e-mails [É]. Rostra envoie aujourd'hui des e-mails de fin d'essai (J-3, J-1, fin) ; rien n'accompagne les premiers jours.

**Ce qu'on construit.** Cinq messages au plus, chacun annulé si l'action est faite :

| Déclencheur | Message |
| --- | --- |
| 24 h après l'inscription, ligne éditoriale non validée | « Votre ligne éditoriale est prête à relire » avec les 3 posts d'exemple |
| 48 h après, aucun compte connecté | « Connectez LinkedIn pour que vos posts partent », avec le temps que ça prend (2 minutes) |
| Premier post publié | Félicitations, lien du post, invitation à ajouter un salarié |
| J+7, un seul compte connecté | « Vos collaborateurs ont 10 fois plus de relations que votre page n'a d'abonnés » [É, LinkedIn] et bouton d'invitation |
| J-3 (existe), enrichi | Bilan de l'essai (posts publiés, temps gagné) et choix de formule |

Une seule personne écrit (« Alexis, Rostra »), en texte simple, avec réponse possible.

**Mise en place.** Nouveaux types dans `notification-center.ts` et `templates.ts` ; évaluation horaire dans la tâche de fond existante, à partir des événements de M8 ; désinscription par type (NOT-01).

**Recette.** R-M9-a : horloge simulée, chaque message part au bon moment et une seule fois. R-M9-b : action faite avant l'échéance, message annulé. R-M9-c : délivrabilité Brevo (essai E2 de la recette des intégrations) ≥ 9/10.

**Indicateur.** Conversion de l'essai ; temps jusqu'au premier post publié.

### M10. Relais d'un post de page par les salariés — M, dépend de LinkedIn

**Pourquoi.** C'est le cœur de l'« employee advocacy ». Selon LinkedIn, 3 % des salariés qui partagent produisent 30 % de l'engagement de l'entreprise, et les salariés ont en moyenne 10 fois plus de relations que la page n'a d'abonnés [É, LinkedIn]. Rostra rédige déjà des posts propres à chaque salarié ; il lui manque le relais simple d'une annonce de la page (salon, recrutement, lancement).

**Ce qu'on construit.**
- Sur un post de page publié : « Proposer en relais ». Rostra rédige pour chaque salarié volontaire un court commentaire de relais dans sa voix (M1), envoyé à valider comme un post normal.
- Le relais part en étalé (pas tous à la même minute, PUB-06), au créneau de chacun.
- Le salarié peut refuser sans motif : l'adhésion reste volontaire (§10.2 du cahier des charges).

**Mise en place.** Posts API : repartage avec `reshareContext.parent` (URN du post de la page) [V, documentation Posts API ; essai réel nécessaire] ; nouvelle origine de post `relais` ; lien parent dans `posts` ; aperçu du post relayé dans `post-preview.tsx`.

**Recette.** R-M10-a : relais publié sur un profil de test, visible comme repartage avec commentaire. R-M10-b : post de page supprimé avant le relais → relais annulé avec motif. R-M10-c : 5 salariés relaient le même post → départs espacés d'au moins 30 minutes.

**Indicateur.** Part des salariés connectés qui relaient au moins un post par mois (repère : 3,86 % de partageurs dans les grandes organisations [É, DSMN8] ; Rostra vise beaucoup plus, puisque le texte est prêt).

### M11. Animation des ambassadeurs — S

**Pourquoi.** Supergrow et Sociabble utilisent défis et classements. Sociabble observe qu'un classement s'essouffle vers le troisième mois et conseille de le remettre à zéro [É]. En France, un classement nominatif des salariés pose une question de droit du travail et de RGPD (surveillance, pression) : la participation doit rester volontaire.

**Ce qu'on construit.** Dans Équipe : la régularité de l'équipe (posts publiés par mois, série collective), et un classement **facultatif**, activé par l'administrateur et visible seulement des salariés qui y ont consenti, remis à zéro chaque trimestre. Uniquement des données produites par Rostra (posts validés, publiés, relais), jamais des statistiques LinkedIn de profil (L7).

**Recette.** R-M11-a : un salarié qui n'a pas consenti n'apparaît pas et ne voit pas le classement. R-M11-b : remise à zéro au changement de trimestre.

**Décision à prendre (D5).** Classement nominatif facultatif, ou seulement des chiffres d'équipe.

### M12. Marque blanche et portail agence — M

**Pourquoi.** Les agences sont une cible du cahier des charges (5 à 50 entreprises chacune). MagicPost les attire avec la validation par le client et des rapports en marque blanche, à 39 € par siège [V]. ROL-03 (logo et couleurs de l'espace client) et ROL-04 (masquer Rostra dans les e-mails) ne sont pas faits.

**Ce qu'on construit.** Par espace client : logo, couleur principale, nom de l'expéditeur des e-mails (« Agence X via Rostra », puis domaine propre en option plus tard) ; rapport mensuel au logo de l'agence ; page de validation du client sans le nom des autres clients (ROL-02, déjà fait). Prix agence par compte, dégressif dès 20 comptes (déjà prévu).

**Mise en place.** Colonnes de marque sur `workspaces` ; thème CSS par espace (jetons de couleur) ; gabarits d'e-mail paramétrés ; contrôle de contraste à l'enregistrement de la couleur (accessibilité AA).

**Recette.** R-M12-a : un client d'agence ne voit jamais « Rostra » dans les e-mails si l'option est cochée. R-M12-b : couleur illisible refusée. R-M12-c : rapport PDF au logo de l'agence.

### M13. Rétention : résiliation, pause, offre annuelle — S

**Pourquoi.** Un parcours de résiliation qui demande le motif puis propose une solution adaptée retient 15 à 30 % des tentatives [É]. Le churn involontaire (carte expirée, paiement refusé) pèse environ un tiers du churn total [V, Recurly 2026]. La remise annuelle la plus courante est de deux mois offerts, soit 16,7 % [V, Recurly]. Aujourd'hui, la résiliation passe directement par le portail Stripe.

**Ce qu'on construit.**
- Avant le portail Stripe : une page « Résilier » dans Mon compte → abonnement. Un motif à choisir (trop cher, pas assez de résultats, textes à retoucher, plus le temps, changement d'outil, autre).
- Une réponse adaptée : **pause de 1 à 3 mois** (publication arrêtée, données gardées, rien facturé), passage à moins de comptes, ou appel avec Alexis pour « textes à retoucher ». Puis la résiliation, sans obstacle : la « résiliation en trois clics » obligatoire envers les consommateurs depuis juin 2023 sert de règle, même en B2B.
- E-mail de carte bientôt expirée, 30 jours avant ; relances intelligentes de Stripe activées.
- Offre annuelle mise en avant sur la page tarifs et au premier paiement : deux mois offerts.

**Mise en place.** Statut `paused` dans la facturation (Stripe : `pause_collection`) ; table `cancellation_feedback` ; événements M8 ; e-mail `carte_expire`.

**Recette.** R-M13-a : la résiliation se fait en trois clics au plus après l'écran de motif. R-M13-b : pendant la pause, aucune rédaction ni publication, aucune facture ; reprise automatique à la date prévue. R-M13-c : carte de test qui expire le mois suivant → e-mail reçu.

**Indicateur.** Churn mensuel (cible : sous 3 %) ; part des résiliations transformées en pause.

### M14. Support et confiance — M

**Pourquoi.** Un client en libre-service qui bloque cherche une réponse tout de suite, sans écrire au fondateur. Les ETI demandent un minimum : DPA, sous-traitants, hébergement UE, page sécurité (Rostra les a), puis SSO SAML pour les plus grandes [Est.]. Le site sso.tax rappelle qu'il vaut mieux ne pas réserver le SSO à une offre hors de prix [V].

**Ce qu'on construit.**
- **Centre d'aide** : 15 articles courts pour commencer, un par question réelle du pilote (connecter une page, reconnecter un compte, importer l'archive, inviter un salarié, comprendre un marqueur, modifier un créneau…). Lien « Aide » sur chaque écran vers l'article qui le concerne.
- **Chat** : Crisp (éditeur français, offre gratuite puis 45 $/mois [É]) ou un simple formulaire relié à l'adresse support au départ. Recommandation : le formulaire tant qu'il y a moins de 30 clients.
- **Page de statut** publique (statut.rostra.pro) alimentée par la supervision existante (`/sante`) : publication LinkedIn, rédaction, e-mails.
- **Nouveautés** : les annonces du back-office (ADM-06) existent ; ajouter une page publique « Nouveautés » datée, utile au référencement et à la confiance.
- **SSO SAML** : plus tard, à la première ETI qui le demande (la connexion Microsoft existe déjà).

**Recette.** R-M14-a : chaque écran de l'application a un lien d'aide qui ouvre le bon article. R-M14-b : panne simulée de la file de publication → la page de statut passe en « incident » en moins de 5 minutes.

### M15. Parrainage et programme partenaires — S

**Pourquoi.** Le parrainage récompensé des deux côtés a fait la croissance de Dropbox (35 % des inscriptions quotidiennes à son pic [É]). Qonto verse jusqu'à 160 € en deux paliers liés à l'usage réel du filleul [V]. Lemlist verse 25 % de commission pendant 12 mois à ses affiliés [V].

**Ce qu'on construit.**
- **Parrainage client** : un lien personnel dans Mon compte ; un mois offert pour le parrain et le filleul, versé quand le filleul a payé son premier mois (pas avant : pas de fraude à l'inscription).
- **Partenaires** (agences, consultants LinkedIn, experts-comptables) : 20 % pendant 12 mois, suivi manuel au départ dans le back-office, outil dédié seulement au-delà de 10 partenaires actifs.

**Mise en place.** Codes promo Stripe (FAC-03) générés par parrain ; table `referrals` ; crédit appliqué par le webhook de paiement.

**Recette.** R-M15-a : inscription par lien, paiement du filleul → un mois crédité aux deux, une seule fois. R-M15-b : auto-parrainage (même carte ou même domaine) refusé.

### M16. Outils gratuits sur le site — S chacun

**Pourquoi.** Taplio attire des visiteurs avec des générateurs gratuits ; HubSpot revendique 4 millions de sites évalués par son Website Grader [É]. Un outil utile qui montre la qualité de Rostra est la meilleure page de vente.

**Ce qu'on construit (dans cet ordre).**
1. **Aperçu « voir plus »** : coller un texte, voir où LinkedIn le coupe sur téléphone et sur ordinateur. Aucune IA, aucun coût. Le composant `post-preview.tsx` existe déjà.
2. **Testeur « ça sonne IA ? »** : la partie « règles » de M2, sans IA, qui surligne les tics. Rappel du bouton « AI slop » de LinkedIn.
3. **Ligne éditoriale en 1 minute** : l'adresse du site → un post d'exemple (la fonction du démarrage), avec limite d'usage et capture de l'e-mail pour recevoir les trois autres.

**Recette.** R-M16-a : Lighthouse ≥ 90 sur mobile (SIT-07). R-M16-b : limite d'usage par adresse IP respectée ; coût IA de l'outil 3 plafonné par jour.

**Indicateur.** Inscriptions venues des outils.

### M17. Connecteur MCP — M, plus tard

**Pourquoi.** Six concurrents en ont un. Il permet à un utilisateur de dire à Claude ou ChatGPT « prépare un post sur notre salon pour le compte de JP » sans ouvrir Rostra. L'API d'échange (PUB-10) en est déjà la base. Il ne contredit pas le principe « zéro effort » s'il reste facultatif et invisible pour qui ne s'en sert pas.

**À faire quand** une agence ou un client le demande. Mêmes règles que l'application : rien ne part sans validation. Fait le 09/12/2026 (voir « Avancement »).

### M18. Rédaction en anglais par compte — S

**Pourquoi.** Les ETI exportatrices et leurs commerciaux publient en anglais. Le site a une version anglaise ; la rédaction ne connaît pas de langue par compte.

**Ce qu'on construit.** Langue de rédaction sur la fiche du compte (français par défaut, anglais), passée aux consignes de rédaction ; les règles de style (M2) ont leur liste anglaise.

**Recette.** R-M18-a : une semaine rédigée en anglais pour un compte, en français pour les autres, dans le même espace.

---

## 5. Feuille de route

Le calendrier suit `passage-en-reel.md` : le délai qui commande, c'est l'examen de LinkedIn (palier Development, puis Standard). Tout ce qui n'en dépend pas se fait pendant ce temps.

| Vague | Quand | Chantiers | But |
| --- | --- | --- | --- |
| 0 | Tout de suite | Retrait de « Publier sans me demander » ; décisions D1 et D5 | Ne pas compromettre la revue LinkedIn |
| 1 | Pendant l'examen LinkedIn (≈ 4 semaines) | M2, M1, M8, M6, M9 | Des textes qui ne sonnent pas IA, et la mesure en place avant les premiers clients |
| 2 | À l'ouverture des ventes (profils) | M7, M13, M14, M15, M3, M16 (outil 1) | Convertir, retenir, aider, se faire recommander |
| 3 | Après le palier Standard (pages) | M5, M10, M11, M12, M4 | Résultats chiffrés, diffusion par les salariés, agences |
| Plus tard | Sur demande | M17, M18, SSO SAML, M16 (outils 2 et 3) | Écosystème, international, grands comptes |

Chaque chantier terminé se coche dans la carte Notion TK-531, avec sa date et son commit.

### Avancement

| Chantier | État | Ce qui reste |
| --- | --- | --- |
| M1 | Fait le 04/12/2026. Lien depuis le démarrage fait le 10/12/2026 : à l'étape 3, « Plus d'options » mène directement à la page « Voix » du profil dont la personne est titulaire (« Apprendre ma voix de mes anciens posts LinkedIn »), une ligne par profil s'il y en a plusieurs ; sans profil connecté, l'indication reste. Page « Voix » de chaque profil, ouverte depuis sa fiche. On y dépose l'archive LinkedIn (ZIP, lecture du seul `Shares.csv`, sans dépendance) ou le fichier `Shares.csv` seul. Les 30 posts récents de plus de 200 caractères sont gardés (`reference_posts`, source `archive`). L'empreinte de voix fait 8 points au plus, est modifiable et peut être oubliée (`voice_fingerprints`, migration 060). À la rédaction : l'empreinte plus 5 posts publiés, seulement avec le consentement à l'apprentissage du titulaire ; l'empreinte et les posts sont effacés au retrait de ce consentement. Une tournure que le titulaire emploie lui-même n'est pas reprise par M2. Essayé en réel le 04/12 avec la clé Anthropic (6 posts d'essai, empreinte juste, 0,011 €) | R-M1-a sur une vraie archive (nom et colonnes du fichier confirmés) ; R-M1-d, le test à l'aveugle avec JP ou Alexis |
| M8 | Fait en partie le 04/12/2026. Back-office › Croissance : entonnoir par semaine d'inscription (ligne, LinkedIn, premier post validé puis publié, activation à 3 posts en 14 jours, collègue ajouté, abonnement), délai médian jusqu'au premier post, conversion des essais terminés, clients à appeler avec leur score de santé. Tout est calculé à partir des données du service : pas de traceur ni de nouvelle collecte, donc pas de table `product_events` (`packages/services/src/admin/growth.ts`) | Avis à 30 jours fait le 04/12/2026 : carte « Votre avis » sur l'Accueil du propriétaire (0 à 10, commentaire facultatif, « Plus tard »), au plus une fois tous les 90 jours ; score NPS et commentaires dans Croissance (migration 069). Reste : vérifier la page avec un vrai compte du back-office, qui exige la double authentification. Décision D8 : confirmer le moment « aha » |
| M13 | Fait en partie le 04/12/2026. Abonnement › « Résilier l'abonnement » : le propriétaire choisit un motif parmi 7, avec une précision facultative. Rostra lui fait une proposition adaptée : mettre des comptes en pause, l'économie réelle du paiement annuel (affichée seulement si la grille la donne), apprendre la voix, être rappelé. Ensuite, un clic mène au portail Stripe pour résilier. Les motifs s'affichent dans Back-office › Croissance (migration 061). Essayé dans le navigateur, sur ordinateur et téléphone | Pause de 1 à 3 mois faite le 09/12/2026 : proposée sur la page de résiliation pour les motifs « trop cher », « plus le temps », « arrêt d'activité » et « autre ». Le prélèvement est suspendu chez Stripe (`pause_collection`) ; ni rédaction ni publication pendant la pause, reprise automatique, ou anticipée par « Reprendre maintenant » (migration 070). Activer dans Stripe les e-mails de carte expirée et les relances intelligentes (réglages Stripe, pas de code). Prix annuels à fixer |
| M9 | Fait le 04/12/2026. Relances par e-mail pendant l'essai, chacune une seule fois, et seulement si l'action attendue n'est pas faite au moment de l'envoi. « Démarrage » part à 24 h, sans ligne éditoriale ni compte. « Connexion » part à 48 h, sans compte LinkedIn. « Premier post » part dès la première publication, avec le lien du post et une invitation à ajouter un collègue. « Équipe » part à 7 jours, si le client est seul dans l'espace avec un compte connecté. Une relance au plus toutes les 20 h, aucune dans les 3 derniers jours (les rappels de fin d'essai prennent le relais). Réglable dans les préférences d'e-mail (`essai_relance`). Envoi par la tâche horaire de facturation | Posts d'exemple dans les relances faits le 10/12/2026 : quand les posts d'exemple du démarrage sont rédigés, la relance « démarrage » (24 h) s'intitule « Vos trois premiers posts sont prêts » et en cite le début (280 caractères, coupés sur un mot), avec « Voir les posts et connecter LinkedIn » ; la relance « connexion » (48 h) les cite aussi. Sans exemples mais avec le site déjà indiqué, la relance « démarrage » ne demande plus l'adresse du site. Reste : délivrabilité réelle chez Brevo (essai E2) ; mesurer l'effet dans Back-office › Croissance (conversion, délai jusqu'au premier post) |
| M6 | Fait le 04/12/2026. Rostra est installable : manifeste, icônes générées depuis le symbole (`apps/web/scripts/icones-application.mjs`), ouverture en plein écran. Notifications › « Sur cet appareil » active ou coupe les notifications de l'appareil. Sur iPhone, la page explique comment ajouter Rostra à l'écran d'accueil d'abord. Le worker pousse chaque minute les notifications qui demandent un geste : posts prêts, rappel, nouvelle version, post à revalider, erreur, connexion expirée, demande traitée, post publié. Un appareil disparu est retiré. Seules les adresses des services Apple, Google, Mozilla et Microsoft sont acceptées (migration 062). Essayé en réel avec Chrome : abonnement enregistré et envoi accepté par le service de Google | R-M6-a/b/c sur un vrai iPhone et un vrai Android, avec les clés VAPID en production (`docs/deploiement.md`). Relancer le worker local pour qu'il lise les clés. Invitation à installer faite le 10/12/2026 : juste après une validation sur téléphone (dans l'application ou depuis le lien de l'e-mail), une carte propose d'ajouter l'application à l'écran d'accueil, avec le bouton d'installation de Chrome quand il est disponible, sinon la marche à suivre (menu ⋮ sur Android, Partager sur iPhone). Rien sur ordinateur ni une fois l'application installée ; « Non merci » l'écarte pour de bon sur l'appareil. Essayée dans le navigateur (Android, iPhone, ordinateur), sans violation d'accessibilité |
| M16 | Outils 1 et 2 faits le 04/12/2026, réunis sur une page publique : `/testeur-post-linkedin`. On y voit l'aperçu de ce que lit le lecteur avant « voir plus » sur téléphone, la longueur, les hashtags, et les tournures « IA » avec un conseil pour chacune (contrôle de M2). Tout se calcule dans le navigateur, sans IA ni envoi. La page est indexable, avec sa FAQ en données structurées, dans le plan du site et le pied de page. Vérifiée sur ordinateur et téléphone (axe : aucune violation grave) | Outil 3 fait le 09/12/2026 : `/exemple-de-post-linkedin`, un post d'exemple rédigé par l'IA à partir du site, sans compte ni collecte d'e-mail. Limité à 3 essais par heure et par adresse IP (gardée sous forme d'empreinte) et à 100 par jour en tout (`PUBLIC_TOOL_DAILY_CAP`) ; le résultat reste consultable 7 jours (migration 071). Le post d'exemple, ici comme au démarrage, ne met plus de hashtag. Mesure des inscriptions faite le 10/12/2026 : les liens « Essai gratuit » des deux outils portent leur origine (`/inscription?depuis=testeur`, `?depuis=exemple`), sans cookie ni traceur ; elle suit la demande d'inscription puis l'organisation (migration 079). Depuis un exemple rédigé, le lien porte aussi l'exemple : le nom de l'entreprise est pré-rempli et le site déjà lu devient celui du premier espace (pas pour une agence), si bien que les posts d'exemple du démarrage se rédigent dès l'inscription. Back-office › Croissance › « D'où viennent les inscrits » : inscrits, LinkedIn connecté, activés et abonnés par origine (outil exemple, testeur, parrainage, le reste). Sous un exemple rédigé, la page annonce les trois autres posts : l'essai les rédige à partir du même site dès le démarrage, ce qui tient la promesse de l'outil 3 sans recueillir d'adresse e-mail (10/12/2026). Reste : Lighthouse sur le domaine définitif |
| M10 | Fait le 09/12/2026, avec le LinkedIn simulé. Sur un post publié par la page, « Proposer en relais aux collègues » (gestion du contenu) crée une demande pour chaque profil connecté qui a un titulaire. Chaque profil reçoit un commentaire de 2 à 4 phrases dans sa voix, sans visuel ni lien, au premier créneau libre de son compte ; son titulaire le valide, le modifie ou le refuse (un relais refusé n'est pas remplacé par un autre sujet). Le post part comme repartage du post de la page (`reshareContext` de l'API Posts) ; une page publiée à la main ou un compte en scénario Make ne peuvent pas être relayés, avec un message clair. Un post n'est proposé qu'une fois (migration 072, consignes en version `2026-12-09.2`) | Essai réel dès que LinkedIn ouvre l'accès (le repartage demande `w_member_social`, déjà demandé) ; décider si les relais comptent dans le quota de posts (aujourd'hui oui) ; la part de collègues qui valident se lit dans Croissance › « Usage des fonctions » depuis le 10/12/2026 |
| M4 | Fait le 09/12/2026, avec le LinkedIn simulé. Section « Vidéo ou sondage » de la page du post : une vidéo MP4 (3 s à 30 min, 200 Mo au plus, contrôlée à l'envoi, refus clair sinon) ou un sondage (question de 140 caractères, 2 à 4 réponses de 30 caractères, durée de 1 à 14 jours), saisi à la main ou proposé par l'IA à partir du texte. Un seul format par post : la vidéo ou le sondage remplace les images et le visuel. L'aperçu, la page de validation par lien et l'e-mail de publication manuelle les montrent ; la vidéo se lit par morceaux (requêtes Range). À la publication, la vidéo passe par l'API Videos (envoi en parties, attente du traitement) et le sondage par `content.poll` de l'API Posts ; un compte en scénario Make reçoit un message clair (migration 073). Le 10/12/2026 : envoi d'une vidéo depuis le formulaire « Créer » (champ « Ou une vidéo », vidéo ou photos mais pas les deux, contrôle avant l'envoi, mention « vidéo » dans le suivi des demandes) ; correction des vidéos de plus de 10 Mo, refusées jusque-là par la limite du proxy Next, par Caddy et par la base (migration 077, 200 Mo pour les vidéos) | Sondage proposé d'office fait le 10/12/2026 : à la rédaction hebdomadaire, un compte publié par l'API et sans sondage depuis 30 jours reçoit une proposition sur l'un de ses posts de la semaine (de préférence un post sans photo). L'IA dit d'abord si le sujet s'y prête (pas pour une annonce, un témoignage, un remerciement, une actualité ou un sujet sensible) ; si oui, le post arrive à valider en sondage d'une semaine, sans visuel préparé. Une réponse trop longue pour LinkedIn est écartée. Le petit appel ne compte pas dans le quota. Les comptes publiés par un scénario Make ou à la main ne sont pas concernés. Retirer le sondage rend le post en texte seul, avec « Préparer un visuel ». Reste : essai réel dès que LinkedIn ouvre l'accès (R-M4-a, R-M4-c, sondage sur une page) |
| M17 | Fait le 09/12/2026. Connecteur MCP à l'adresse `/mcp` (HTTP « streamable », sans état). L'assistant s'enregistre tout seul (OAuth 2.1, enregistrement dynamique), la personne se connecte à Rostra, choisit l'espace et autorise ; PKCE S256 obligatoire, jeton d'accès d'une heure, jeton de renouvellement de 30 jours remplacé à chaque usage, code rejoué = accès retiré. L'assistant agit avec les droits de la personne : lister les comptes et les posts, demander un post (rédigé par Rostra, puis validé par le titulaire), proposer une idée, suivre ses demandes. Aucun outil ne valide, ne modifie ni ne publie. Mon compte › « Assistants IA connectés » (visible seulement s'il y en a) retire l'accès ; article d'aide `/aide/assistant-ia` (migration 074). Essayé de bout en bout par HTTP et dans le navigateur, et ajouté au test de fumée | Essai avec Claude et ChatGPT sur le domaine définitif (l'adresse doit être en HTTPS publique) ; photos dans une demande faite par l'assistant ; l'usage (assistants connectés, utilisés sur 30 jours) se lit dans Croissance › « Usage des fonctions » depuis le 10/12/2026 |
| M5 | Fait le 09/12/2026 (décision D1). Statistiques des profils lues en direct chez LinkedIn à l'ouverture de l'écran (`memberCreatorPostAnalytics`, permission `r_member_postAnalytics` ajoutée à celles des pages), jamais enregistrées : seul un cache en mémoire de 15 minutes évite de rappeler LinkedIn. Fiche du compte › « Résultats des posts » : impressions et personnes atteintes sur 30 jours, impressions et réactions des 10 derniers posts. Accueil : totaux de chaque profil visible, sous les statistiques du mois. Visibles du titulaire et de ses délégués seulement ; connexion expirée, permission absente, formule sans statistiques ou LinkedIn muet : message clair, aucun chiffre inventé. Tests R-M5-b (éditeur, administrateur et lecteur non délégués ne voient rien), R-M5-c (aucune ligne en base) et R-M5-d (export et rapport sans chiffre de profil) ; essayé dans le navigateur avec LinkedIn simulé | R-M5-a avec un vrai profil quand LinkedIn aura accordé `r_member_postAnalytics` (chiffres identiques à ceux de LinkedIn) ; reconnexion des profils déjà connectés pour obtenir la permission |
| D2 | Fait le 04/12/2026. « Publier sans me demander » est retiré : le service refuse de l'activer, la migration 063 retire les accords déjà donnés, et l'option a disparu de l'écran du compte, de la page de connexion et des CGU. VAL-11 est marquée « retirée » dans le cahier des charges | Faire relire les CGU modifiées par le juriste, avec les autres textes légaux |
| M7 | Fait le 04/12/2026. En bas de l'Accueil, « Votre régularité » montre la série de semaines avec au moins un post publié, les posts publiés et les heures de rédaction évitées (estimation affichée : minutes par post, réglables dans le back-office, 45 par défaut). Le récapitulatif du lundi cite la série à partir de 2 semaines. Tout vient des données du service (`packages/services/src/reporting/value.ts`) | Bilan trimestriel fait le 10/12/2026 : en bas de l'Accueil, « Bilan du trimestre (PDF) » et « Bilan du trimestre dernier », pour la direction (formule avec rapports). C'est le rapport mensuel sur trois mois, avec « Ce que la régularité vous a apporté » : série de semaines, posts publiés, heures de rédaction évitées. Case « Bilan avec la valeur médiatique des pages » : impressions des pages ÷ 1 000 × coût publicitaire de référence (30 € par défaut, réglable dans le back-office), présentée comme un coût évité, jamais un revenu ; les profils n'y entrent pas (R-M7-b). Corrigé au passage : la ligne des abonnés du rapport perdait sa flèche (« 1 840 2 015 »). Reste : vérifier les chiffres avec les vraies statistiques des pages, et le coût de référence avec un client |
| M15 | Parrainage client fait le 04/12/2026. Le lien personnel est dans Abonnement › « Parrainez une entreprise » ; l'inscription par ce lien rattache le filleul, sans auto-parrainage (même organisation, ou même domaine professionnel). Le parrainage est qualifié au premier paiement par la tâche de facturation. Back-office › Croissance › « Parrainages à créditer » : l'éditeur crédite un mois aux deux dans Stripe, puis marque le parrainage comme crédité (migration 064). Crédit automatique fait le 10/12/2026 : à chaque passage de la facturation, chaque côté d'un parrainage qualifié reçoit dans Stripe un coupon du montant d'un mois hors taxes (un douzième pour un abonnement annuel), utilisable une fois, ajouté aux remises déjà en place sur son abonnement : la prochaine facture est déduite d'un mois, TVA comprise. Un côté sans abonnement actif (parrain encore en essai) attend ; chaque côté crédité est noté avec la référence du coupon, si bien qu'une reprise après un refus de Stripe ne crédite jamais deux fois. « Parrainages à créditer » ne montre plus que les parrainages dont un côté attend, avec l'état de chacun ; le bouton manuel reste pour finir à la main. Article d'aide complété (migration 080) | Appliquer la migration 080 en production ; programme partenaires agences (20 % pendant 12 mois), suivi à la main |
| M14 | Fait en partie le 04/12/2026. Centre d'aide public `/aide` : 12 articles par thème, qui citent les libellés réels de l'interface, chacun indexé et dans le plan du site. Page de statut `/statut` : application, publication sur LinkedIn et rédaction, calculées en direct à partir de la supervision et de la pause de l'IA, avec une explication pour le client. Liens dans le pied de page et dans Mon compte › Support | Formulaire de contact et page « Nouveautés » faits le 10/12/2026 (décision D7). Mon compte › Support est ouvert à tout membre de l'espace : sujet et message, envoyés par e-mail avec l'adresse de la personne en réponse, au support de Rostra (`SUPPORT_EMAIL`) ou à l'agence pour le contact d'un client d'agence ; au plus 5 messages par heure. Les demandes adressées à Rostra s'affichent dans Back-office › Supervision, où on les classe une fois la réponse envoyée (migration 075). Article d'aide « Contacter le support ». Page publique `/nouveautes`, datée, dans le plan du site et le pied de page ; n'y entre qu'une fonction utilisable en production (`apps/web/src/app/(site)/nouveautes/entries.ts`, à compléter à chaque mise en ligne). Essayé dans le navigateur, ordinateur et téléphone, sans violation grave d'accessibilité. Reste : Crisp au-delà de 30 clients ; SSO SAML à la demande d'une ETI ; enrichir l'aide avec les questions du pilote ; relancer le test de fumée (étape M14 ajoutée) |
| M3 | Fait le 04/12/2026. Chaque semaine, le titulaire d'un profil reçoit une question précise, tirée d'une banque de 12 et différente chaque semaine ; aucune IA à cette étape. Elle s'affiche sur l'Accueil (« Votre question de la semaine ») et dans le récapitulatif du lundi. La réponse, de deux ou trois phrases (dictée possible sur téléphone), devient une idée retenue pour son compte ; « Pas cette semaine » l'écarte jusqu'au lundi suivant (migration 065) | Réponse par e-mail faite le 10/12/2026 : le récapitulatif du lundi porte une adresse de réponse signée (compte et semaine de la question, `question-…@` sur le sous-domaine de réception) ; répondre suffit. Seul le titulaire du profil est accepté, l'e-mail cité (Gmail, Outlook, Apple Mail, en français ou en anglais) et la signature sont retirés, une question de plus de 28 jours est écartée ; mêmes protections que IDE-07 (indésirables, SPF, doublons, limite quotidienne). Sans réception configurée, l'e-mail renvoie à l'Accueil comme avant. « Ne plus me poser de questions », sous la carte de l'Accueil, coupe la question partout (Accueil et récapitulatif) ; le réglage « Question de la semaine » des notifications la rétablit. Reste : activer la réception chez Brevo et faire R-M3-a avec de vrais Gmail et Outlook ; le taux de réponse et la part des posts validés sans retouche se lisent dans Croissance › « Usage des fonctions » depuis le 10/12/2026 ; carte non vue en navigateur, faute de profil connecté dans la démonstration |
| M18 | Fait le 04/12/2026. Langue des posts par compte (français ou anglais), réglée sur la page « Voix du compte » (lien « Voix et langue des posts » de la fiche, pages comprises). En anglais, la consigne de rédaction le précise ; les marqueurs [À COMPLÉTER] restent en français pour l'équipe (migration 066, PROMPT_VERSION 2026-12-04.3) | Liste anglaise des tics d'écriture IA faite le 10/12/2026 : le contrôle M2 cherche aussi, dans tous les posts, 26 formules anglaises toutes faites (« in today’s fast-paced world », « let’s dive in », « delve into »…), l'opposition « it’s not X, it’s Y » et les relances génériques (« Thoughts? », « Let me know in the comments ») ; la consigne d'un compte en anglais les cite. Mesuré sur un corpus anglais : textes « IA » repérés, aucun texte humain signalé. Reste : essai réel d'une semaine rédigée en anglais |
| M11 | Fait le 04/12/2026, selon la recommandation D5. Équipe › Membres › « L'équipe depuis le … » montre à tous les posts publiés du trimestre, les personnes qui ont publié sur leur profil et la série de semaines. Le classement nominatif ne montre que les volontaires (« Apparaître dans le classement »), à partir de deux, et repart à zéro chaque trimestre. Seuls les posts publiés comptent, jamais les statistiques LinkedIn de profil (migration 067). Défi du mois fait le 10/12/2026 : le propriétaire ou un administrateur fixe un objectif commun, en posts publiés sur les profils de l'équipe dans le mois (proposé : deux par titulaire). Il vaut chaque mois jusqu'à ce qu'on le change ou le retire, la progression repart de zéro le 1er ; une barre montre où en est l'équipe et les jours restants. Personne n'y est compté à part (D5). Essayé dans le navigateur, ordinateur et téléphone (migration 081) | Appliquer la migration 081 en production |
| M12 | Marque blanche des e-mails faite le 04/12/2026 (ROL-04). Mon compte › Clients › « Votre nom auprès de vos clients » : le propriétaire d'une agence choisit le nom de l'expéditeur. Les contacts de ses clients reçoivent rappels et récapitulatifs sous ce nom, avec la même adresse d'envoi ; l'équipe de l'agence garde « Rostra » (migration 068). La charte de chaque espace (logo, couleurs) existait déjà pour les visuels | Logo et couleur de l'agence faits le 10/12/2026 (ROL-03). Même page, « Votre marque auprès de vos clients » : logo PNG ou JPEG de 300 Ko au plus et couleur des boutons et des liens ; une couleur trop claire pour un texte blanc (contraste AA sous 4,5) est refusée (R-M12-b). Les contacts des clients d'agence voient le logo à la place de celui de Rostra dans le menu, la couleur sur les boutons et les liens, et le nom de l'agence dans l'onglet du navigateur ; la page de validation ouverte depuis un e-mail porte la même marque. Le rapport mensuel PDF porte le logo et la couleur de l'agence, sans mention de Rostra (R-M12-c). L'équipe de l'agence garde Rostra. Logo servi par `/logo-agence/{organisation}`, mis en cache tant qu'il ne change pas (migration 076). Essayé dans le navigateur, ordinateur et téléphone, sans violation grave d'accessibilité. Reste : domaine d'envoi propre à l'agence |
| M2 | Fait le 04/12/2026. Contrôle sans IA (`packages/core/src/writing/ai-tells.ts`) et avis `style_ia` du vérificateur. Un tic repéré par le code, ou deux relevés par le vérificateur, déclenchent une réécriture. Celle-ci est écartée si elle apporte un problème de fond. Un tic qui reste devient un simple avertissement. Les accroches proposées (GEN-08) qui contiennent un tic sont écartées. Le rapport de rédaction garde `styleFound`. Consignes en version `2026-12-04.1` | R-M2-a sur 30 posts Secutop réels ; R-M2-b et R-M2-c sur une semaine rédigée avec la vraie clé. Décision : la règle commune « une question au lecteur » (EDI-02) doit-elle rester active par défaut ? |
| Recette du 04/12, étape 2 | Posts d'exemple avant la connexion, faits le 10/12/2026. Dès que le site de l'entreprise est connu (étape 1 du démarrage), le worker lit la page d'accueil et rédige trois posts d'exemple en un seul appel à l'IA, hors quota : offre ou savoir-faire, conseil pratique, façon de travailler. Ils s'affichent en aperçu à l'étape « Comptes LinkedIn », sous le bouton de connexion, avec « Rostra rédige… » pendant la rédaction. À la première connexion d'un compte, chacun devient une demande de post pour ce compte, au nom de son titulaire : la rédaction le reprend dans sa voix, avec visuel et créneau, et il arrive à valider comme les autres. Une seule fois par espace, dans les 30 jours après sa création ; un site illisible ou une IA indisponible (essai terminé) est retenté le lendemain. Le site reste une donnée, jamais une consigne ; aucune publication sans validation (migration 078) | Essayer avec la vraie clé Anthropic sur un vrai site ; comparer dans Croissance › « Usage des fonctions » (essais avec ou sans posts d'exemple, depuis le 10/12/2026) si la connexion LinkedIn arrive plus vite |

---

## 6. Recette d'ensemble

**Principe.** Chaque chantier a ses essais (codes R-Mx), consignés dans un procès-verbal sur le modèle de `recette-integrations.md` : essai, date, résultat, preuve (capture, requête, journal). Un chantier n'est terminé que lorsque ses essais passent **en réel** (vraies clés, vrai compte LinkedIn de test), pas seulement en simulation : c'est la leçon de la recette du 04/12.

**Trois niveaux.**
1. **Automatique** : tests unitaires et Playwright (ordinateur et téléphone) ajoutés à `npm run check` et à l'intégration continue, comme pour le reste du produit.
2. **Réel** : essais R-Mx sur l'espace Démo avec un profil LinkedIn de test, puis sur un compte Secutop volontaire.
3. **Usage** : le pilote Secutop (étape 24 de `passage-en-reel.md`) sert de banc d'essai pendant 4 semaines, avec les indicateurs ci-dessous relevés chaque lundi.

**Tableau de bord de la recette d'usage.**

| Indicateur | Source | Cible | Repère du marché |
| --- | --- | --- | --- |
| Posts validés sans modification | Rostra (SUI-02) | ≥ 60 % | — |
| Délai médian rédaction → validation | Rostra | ≤ 48 h | — |
| Créneaux tenus dans la semaine | Rostra | ≥ 90 % | — |
| Temps jusqu'au premier post publié (nouvel inscrit) | M8 | ≤ 1 jour | 1 j 12 h médian [É, Userpilot] |
| Activation (3 posts publiés en 14 jours) | M8 | ≥ 40 % des inscrits | 37,5 % [É] |
| Conversion de l'essai | M8 | ≥ 10 % | 4–6 % moyen, 10–15 % excellent [V] |
| Churn mensuel | Stripe + M8 | < 3 % | 2,5–5 % bon, < 1,5 % excellent [V] |
| NPS à J+30 | M8 | ≥ 40 | 30–41 [É] |
| Test à l'aveugle de la voix (R-M1-d) | Pilote | 7/10 | — |

---

## 7. Décisions à prendre

| # | Décision | Recommandation |
| --- | --- | --- |
| D1 | Statistiques des profils | Demander `r_member_postAnalytics` dès l'application B ; affichage à la demande, rien gardé au-delà de 48 h |
| D2 | « Publier sans me demander » | Retirer l'option (politique IA de LinkedIn) |
| D5 | Classement des ambassadeurs | Chiffres d'équipe par défaut ; classement nominatif seulement sur consentement de chacun |
| D6 | Prix | Rester dans la fourchette du marché : 29 à 49 € par compte et par mois selon la formule, deux mois offerts à l'année ; agences dès 20 comptes en dégressif. Repères : Taplio 39–69 $, Supergrow 39 $ (199 $ les 5 comptes), MagicPost 39 € par siège, AuthoredUp 14,95 $ par profil en Business [V] |
| D7 | Chat de support | Formulaire jusqu'à 30 clients, puis Crisp |
| D8 | Moment « aha » de l'essai | 3 posts publiés en 14 jours |

---

## 8. Sources

**Concurrents et marché.**
- Bouton « AI slop » : https://techcrunch.com/2026/07/30/linkedin-adds-a-button-to-report-ai-generated-slop/ · https://fortune.com/2026/07/31/linkedin-seems-like-ai-slop-button-billions-automated-comments-attempts/ · https://entrepreneur.com/business-news/over-a-million-linkedin-users-have-pressed-an-ai-slop-button-in-two-weeks
- Tarifs : https://taplio.com/pricing · https://www.supergrow.ai/pricing · https://authoredup.com/pricing · https://magicpost.in/fr/tarifs · https://contentin.io/pricing/ · https://postiz.com/pricing · https://www.haiilo.com/pricing
- Avis et comparatifs (souvent orientés) : https://contentin.io/blog/taplio-reviews/ · https://authoredup.com/blog/taplio-review · https://magicpost.in/blog/kleo-review · https://www.g2.com/products/hootsuite/reviews · https://www.techradar.com/reviews/agorapulse · https://www.capterra.fr/software/1024105/swello · https://www.g2.com/products/sociabble · https://www.g2.com/products/oktopost/reviews
- Diffusion par les salariés : https://www.linkedin.com/help/linkedin/answer/a6836874 · https://dsmn8.com/blog/personal-voice-ai-vs-generic-ai-linkedin-posts/ · https://dsmn8.com/blog/employee-advocacy-benchmarks-for-2026/ · https://www.linkedin.com/business/marketing/blog/content-marketing/the-amazing-multiple-benefits-when-an-employee-shares-content · https://www.sociabble.com/blog/employee-advocacy/gamification-tactics/ · https://www.oktopost.com/blog/earned-media-value/

**LinkedIn.**
- Politique IA pour les développeurs : https://learn.microsoft.com/en-us/linkedin/marketing/developer-ai-policy
- Revue Community Management : https://learn.microsoft.com/en-us/linkedin/marketing/community-management-app-review
- Posts API : https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api
- Documents API : https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/documents-api
- Statistiques des membres (source tierce) : https://digiday.com/media/linkedin-makes-it-easier-for-creators-to-track-performance-across-platforms

**Bonnes pratiques SaaS.**
- Conversion des essais : https://chartmogul.com/reports/saas-conversion-report/
- Activation : https://userpilot.com/blog/activation-rate-benchmark/ · https://www.appcues.com/blog/product-adoption-benchmarks
- Séries Duolingo : https://blog.duolingo.com/how-duolingo-streak-builds-habit
- Churn : https://www.lennysnewsletter.com/p/monthly-churn-benchmarks · https://www.recurly.com/research/churn-rate-benchmarks
- Résiliation et pause : https://churnkey.co/growth/library/pause-offer-at-cancellation
- E-mails d'essai : https://posthog.com/blog/how-we-built-email-onboarding
- Mesure d'audience et CNIL : https://www.cnil.fr/fr/solutions-pour-la-mesure-daudience
- NPS : https://survicate.com/nps-benchmarks/
- Remise annuelle : https://recurly.com/research/saas-benchmarks-for-subscription-plans
- Parrainage et affiliation : https://qonto.com/fr/referral · https://www.lemlist.com/affiliates
- SSO : https://sso.tax/

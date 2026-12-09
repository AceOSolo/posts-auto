# Connecteur MCP (M17)

Le connecteur permet à un assistant IA (Claude, ChatGPT ou tout client MCP) de travailler dans Rostra au nom d'une personne : « prépare un post sur notre salon pour le compte de Jean-Pierre ». Il est facultatif et invisible pour qui ne s'en sert pas. Mode d'emploi côté client : article d'aide `/aide/assistant-ia`.

## Règle de fond

L'assistant agit avec les droits de la personne qui l'a autorisé, dans l'espace qu'elle a choisi. La sécurité ligne à ligne et la matrice des droits s'appliquent comme dans l'application. **Aucun outil ne valide, ne modifie ni ne publie un post** : un post demandé par l'assistant est rédigé par Rostra, puis validé par son titulaire.

## Adresses

| Adresse | Rôle |
| --- | --- |
| `POST /mcp` | Serveur MCP, HTTP « streamable » sans état : un message JSON-RPC par requête, réponse en JSON. Pas de flux d'événements (`GET` → 405), pas de lot. Versions du protocole : `2025-11-25`, `2025-06-18`, `2025-03-26`. |
| `GET /.well-known/oauth-protected-resource/mcp` | Métadonnées de la ressource (RFC 9728), annoncées par l'en-tête `WWW-Authenticate` d'une réponse 401. |
| `GET /.well-known/oauth-authorization-server` | Métadonnées du serveur d'autorisation (RFC 8414). |
| `POST /oauth/register` | Enregistrement dynamique d'un assistant (RFC 7591). Il ne donne accès à rien seul. |
| `GET /oauth/authorize` | Page d'autorisation : connexion à Rostra, choix de l'espace, « Autoriser » ou « Refuser ». |
| `POST /oauth/token` | Échange du code (`authorization_code`) et renouvellement (`refresh_token`). |

## Sécurité

- PKCE obligatoire, méthode S256 seulement. Le code vaut 10 minutes, une seule fois ; un code rejoué retire les jetons qu'il avait donnés.
- Jeton d'accès d'une heure ; jeton de renouvellement de 30 jours, remplacé à chaque renouvellement. Seules leurs empreintes SHA-256 sont gardées (tables `mcp_clients`, `mcp_codes`, `mcp_grants`, réservées au système).
- Adresses de retour : https, http sur la machine même (applications de bureau), ou schéma propre à une application ; jamais de fragment. La décision renvoie vers l'assistant par une courte page, parce que la politique des formulaires (`form-action`) n'autorise pas une redirection vers une adresse qu'elle ne liste pas.
- La page de décision exige l'origine de Rostra (en plus du cookie SameSite=Lax). Un accès du support (ADM-02) ne peut pas autoriser d'assistant.
- Espace en pause ou organisation fermée : le jeton ne sert plus. Personne retirée de l'espace : chaque outil répond « Reconnectez l'assistant ».
- Retrait par la personne dans Mon compte › « Assistants IA connectés » ; effet immédiat. Ménage horaire des codes périmés, des autorisations finies depuis 30 jours et des assistants jamais autorisés.

## Outils

| Outil | Effet |
| --- | --- |
| `lister_comptes` | Comptes LinkedIn de l'espace, avec leur identifiant et leur titulaire. |
| `lister_posts` | Posts d'une période (7 jours en arrière à 14 jours en avant par défaut, 62 jours au plus) : statut, créneau, texte, décision, lien vers Rostra. |
| `demander_un_post` | Demande de post (sujet, comptes, date souhaitée, liens), comme le formulaire « Créer » ; rédigée dans l'heure, puis validée par le titulaire. Quota de l'espace appliqué. |
| `proposer_une_idee` | Idée dans la boîte à idées. |
| `suivre_mes_demandes` | Les 20 dernières demandes de la personne et leurs posts. |

Une règle refusée (quota, rôle, compte d'un autre espace, date passée) revient à l'assistant comme résultat en erreur, avec le message de l'application.

## Essai

Le test de fumée (`npm run smoke -w @posts-auto/web`) parcourt la découverte, l'enregistrement, l'autorisation, l'échange du code et deux appels d'outil. Avec Claude, il faut une adresse HTTPS publique : à essayer sur le domaine définitif.

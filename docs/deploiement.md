# Mise en production

Un serveur (VPS) hébergé dans l'Union européenne, avec Docker. Tout tient dans `deploy/` :

| Service | Rôle |
| --- | --- |
| `postgres` | Base PostgreSQL 16, non exposée sur Internet |
| `migrate` | Applique les migrations à chaque démarrage, avant le reste, et tient à jour le compte de connexion de l'application |
| `web` | Application et site vitrine (Next.js), port 3000 en interne |
| `worker` | Tâches de fond : publication, rédaction, rappels, facturation, statistiques… |
| `caddy` | HTTPS automatique (Let's Encrypt), ports 80 et 443 |
| `backup` | Sauvegarde chaque nuit de la base (14 jours gardés) et copie miroir des médias ; mesure le disque |

L'image est construite et publiée par l'intégration continue à chaque envoi réussi sur `main` : `ghcr.io/aceosolo/posts-auto:latest`, et une étiquette par commit. Ce montage a été essayé localement : migrations, page de santé, rendu des visuels dans le conteneur, sauvegarde puis restauration.

Pour le passage aux vraies clés, l'ordre des opérations et les délais sont dans [passage-en-reel.md](./passage-en-reel.md).

## 1. Serveur

- **Taille** : 2 vCPU, 4 Go de mémoire et 40 Go de disque suffisent pour les premiers clients. Les médias sont sur ce disque : prévoir plus large si les clients déposent beaucoup de photos. Prendre un hébergeur dans l'UE : Scaleway, OVHcloud ou Hetzner (Allemagne, Finlande), par exemple.
- **Logiciels** : Docker et le plugin Compose.
- **Pare-feu** : seuls les ports 22, 80 et 443 sont ouverts.
- **DNS** : un enregistrement A (et AAAA) de `app.<domaine>` vers le serveur, et `www.` si besoin.

## 2. Configuration

```sh
git clone https://github.com/AceOSolo/posts-auto.git && cd posts-auto/deploy
cp .env.production.example .env
openssl rand -hex 32      # POSTGRES_PASSWORD (compte d'administration de la base)
openssl rand -hex 32      # APP_DB_PASSWORD (compte de connexion de l'application)
openssl rand -base64 32   # clé de TOKEN_ENCRYPTION_KEYS (« k1:<clé> »)
```

Compléter `.env` : domaine, clés des services, `MAIL_FROM`… La clé de chiffrement est à conserver aussi **hors du serveur**, dans un gestionnaire de mots de passe. Sans elle, les connexions LinkedIn et Canva enregistrées ne peuvent plus être lues.

**Deux comptes de base de données.** Les migrations et les sauvegardes utilisent le compte d'administration (`POSTGRES_USER`). Le web et le worker se connectent avec `APP_DB_USER`, créé automatiquement par `migrate` : il n'a aucun droit propre et ne peut que passer par les rôles cloisonnés de l'application. Le web et le worker refusent de démarrer avec un compte superutilisateur sur une adresse publique. Pour changer `APP_DB_PASSWORD` : modifier `.env`, puis `docker compose -f compose.prod.yaml up -d`.

Si le dépôt ou l'image est privé, se connecter au registre avant le premier démarrage : `docker login ghcr.io`, avec un jeton GitHub qui a le droit `read:packages`. Sinon, construire l'image sur le serveur : `docker compose -f compose.prod.yaml build`.

## 3. Démarrage

```sh
docker compose -f compose.prod.yaml pull
docker compose -f compose.prod.yaml up -d
docker compose -f compose.prod.yaml logs -f migrate web worker
curl https://app.<domaine>/sante          # {"ok":true}
curl https://app.<domaine>/sante/stockage # {"ok":true} après la première sauvegarde
```

La première sauvegarde se lance à la main, pour ne pas attendre la nuit (voir section 5).

Accès au back-office pour l'équipe SimplX. La personne crée d'abord son compte par l'inscription, puis :

```sh
docker compose -f compose.prod.yaml run --rm web admin-add prenom.nom@simplx.fr
```

## 4. Mises à jour

```sh
docker compose -f compose.prod.yaml pull && docker compose -f compose.prod.yaml up -d
```

Les migrations passent avant le redémarrage du web et des tâches de fond. Le worker dispose de 120 secondes pour finir un envoi en cours. Revenir en arrière : `IMAGE=ghcr.io/aceosolo/posts-auto:<commit>` dans `.env`, puis `up -d`.

**Attention** : une migration n'est jamais annulée automatiquement. Avant une mise à jour qui en contient, faire une sauvegarde immédiate (voir ci-dessous).

## 5. Sauvegardes et restauration

- **Chaque nuit** (`BACKUP_HOUR`, heure UTC) :
  - base : un fichier `base-<date>.dump` (pg_dump), gardé 14 jours ;
  - médias : une seule copie miroir dans `medias/`, complétée des nouveaux fichiers. Un média supprimé passe dans `medias-supprimes/`, gardé 14 jours. Le volume de sauvegarde reste donc proche de la taille des médias, quel que soit le nombre de jours gardés.
- **Tout de suite** : `docker compose -f compose.prod.yaml exec backup sh /usr/local/bin/sauvegarde.sh now`
- **En cas d'échec** : la passe s'arrête, ne purge rien et journalise `sauvegarde_en_echec`. `/sante/stockage` passe en erreur après 26 heures sans sauvegarde réussie.
- **Copie hors du serveur, indispensable** : le volume `backups` est sur le même disque que la base et les médias. Le synchroniser chaque jour vers un stockage objet d'une autre région. Avec rclone sur le serveur (tâche cron, une heure après la sauvegarde), seuls les fichiers nouveaux ou modifiés sont envoyés, et ce qui disparaît du serveur est d'abord mis de côté dans `historique/` :
  ```sh
  rclone sync /var/lib/docker/volumes/rostra_backups/_data distant:rostra-sauvegardes/courant \
    --backup-dir "distant:rostra-sauvegardes/historique/$(date +%F)" --exclude '*.tmp'
  ```
  Régler sur le stockage distant une expiration de `historique/` conforme à la durée de conservation annoncée aux clients.
- **Restauration** de la base :
  ```sh
  docker compose -f compose.prod.yaml stop web worker
  docker compose -f compose.prod.yaml exec backup sh -c 'pg_restore --clean --if-exists --no-owner -d "$PGDATABASE" /backups/base-<date>.dump'
  docker compose -f compose.prod.yaml start web worker
  ```
  Sur un serveur neuf, lancer d'abord `docker compose -f compose.prod.yaml run --rm migrate` : les rôles PostgreSQL ne font pas partie de la sauvegarde, et cette étape les recrée.
- **Restauration** des médias : recopier `medias/` dans le volume `media` :
  ```sh
  docker compose -f compose.prod.yaml run --rm --no-deps -v rostra_backups:/restauration:ro --user root --entrypoint sh web -c 'cp -a /restauration/medias/. /data/media/ && chown -R node:node /data/media'
  ```
- **Essai de restauration** : une fois par trimestre, dans une base à part (`createdb restauration_essai`), pour s'assurer que les sauvegardes sont lisibles.

## 6. Supervision

Déclarer **deux contrôles** toutes les minutes depuis l'extérieur (UptimeRobot, Better Stack…), avec alerte par e-mail ou SMS. Une réponse autre que 200 déclenche l'alerte. Le public ne reçoit que `{"ok":true}` ou `{"ok":false}` ; la cause est dans les journaux du web (`sante.service`, `sante.stockage`).

| Adresse | Répond 503 quand | Que faire |
| --- | --- | --- |
| `https://app.<domaine>/sante` | la base ne répond pas ; le worker ne bat plus depuis 5 minutes ; aucune passe de publication n'a abouti depuis 15 minutes | `docker compose logs worker`, puis `docker compose up -d` |
| `https://app.<domaine>/sante/stockage` | pas de sauvegarde réussie depuis 26 heures ; disque rempli à 80 % ou plus ; conteneur de sauvegarde arrêté | `docker compose logs backup`, `df -h`, libérer de la place ou agrandir le disque |

- **Journaux** : web, worker et Caddy écrivent une ligne JSON par événement, à lire avec `docker compose logs`. Chaque service garde 50 Mo au plus. Événements à surveiller : `tache.erreur` (tâches de fond), `sauvegarde_en_echec`, `disque_presque_plein`, `linkedin.statistiques_refusees`.
- **Fonctionnement** : la page « Supervision » du back-office montre les files de travail, les erreurs LinkedIn, les connexions qui expirent et les coûts de l'IA.

## 7. Services externes à configurer

| Service | Où | Adresses de retour et webhooks |
| --- | --- | --- |
| LinkedIn | Application de production : Community Management API, puis « Share on LinkedIn » et « Sign In with OpenID Connect » : suivre [passage-en-reel.md](./passage-en-reel.md) | `https://app.<domaine>/comptes/connecter/retour` |
| Stripe | Clés live, produits et prix, Stripe Tax, portail client | Webhook `https://app.<domaine>/api/stripe/webhook` (décision 0007) |
| Brevo | Domaine d'envoi authentifié (SPF, DKIM, DMARC) | — |
| Brevo, réception (facultatif, IDE-07) | Sous-domaine de réception distinct de l'envoi, par exemple `idees.<domaine>`, avec deux enregistrements MX : priorité 10 `inbound1.sendinblue.com.`, priorité 20 `inbound2.sendinblue.com.`. Définir `INBOUND_EMAIL_DOMAIN`, `INBOUND_EMAIL_SECRET` et `INBOUND_EMAIL_WEBHOOK_SECRET`, pour l'application et pour le worker : le récapitulatif du lundi prend alors une adresse de réponse sur ce sous-domaine, et la réponse à la question de la semaine (M3) devient une idée. | Webhook de type `inbound`, événement `inboundEmailProcessed` : `https://app.<domaine>/api/email-entrant/<INBOUND_EMAIL_WEBHOOK_SECRET>` |
| Anthropic | Clé d'API, plafond de dépenses | — |
| Google (facultatif) | Client OAuth « Application Web » | `https://app.<domaine>/connexion/sso/google/retour` |
| Microsoft (facultatif) | Application Entra ID, revendications `email` et `xms_edov` | `https://app.<domaine>/connexion/sso/microsoft/retour` |
| Notifications sur le téléphone (facultatif, M6) | Aucun compte à ouvrir. Générer une fois la paire de clés, sur n'importe quel poste avec Node : `npx web-push generate-vapid-keys`. Définir ensuite `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` et `VAPID_SUBJECT` (`mailto:` d'une adresse de l'éditeur) pour l'application et pour le worker. Ne jamais changer les clés : les appareils déjà abonnés ne recevraient plus rien | — |
| Canva (facultatif) | App du portail développeur Canva, avec capacités API REST (les « intégrations » ont été fondues dans les Apps), à soumettre à la revue de Canva pour les clients extérieurs | `https://app.<domaine>/visuels/canva/retour` |

Une fois les clés en place, `docker compose -f compose.prod.yaml run --rm worker verifier-integrations` vérifie chaque service, sans rien publier. Tant que Stripe est en clés de test, ajouter `--recette` : voir `docs/recette-integrations.md`.

Les prix, les identifiants Stripe et l'identité de l'éditeur se renseignent dans le back-office, page « Offre et éditeur ». `docker compose -f compose.prod.yaml run --rm worker verifier-vente` liste ce qui manque encore pour vendre.

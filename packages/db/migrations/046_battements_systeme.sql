-- Supervision de la production : chaque composant note ici son dernier signe de vie.
--   worker      : la boucle des tâches de fond tourne ;
--   publication : dernière passe de publication terminée sans erreur ;
--   sauvegarde  : dernière sauvegarde complète réussie ;
--   disque      : dernier contrôle du disque, avec le taux de remplissage dans « value ».
-- Lu par /sante et /sante/stockage, qui ne rendent au public qu'un état global.
CREATE TABLE system_heartbeats (
  name text PRIMARY KEY CHECK (name IN ('worker', 'publication', 'sauvegarde', 'disque')),
  beat_at timestamptz NOT NULL,
  value integer CHECK (value IS NULL OR value BETWEEN 0 AND 100)
);

-- RLS sans règle : app_web n'y a aucun accès ; seules les tâches système lisent et écrivent.
ALTER TABLE system_heartbeats ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON system_heartbeats TO app_worker;

-- Le compte de connexion de production n'est plus superutilisateur : verifier-integrations
-- lit l'état des migrations sous app_worker, en lecture seule.
GRANT USAGE ON SCHEMA migrations TO app_worker;
GRANT SELECT ON migrations.kysely_migration TO app_worker;

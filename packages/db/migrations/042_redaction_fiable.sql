-- La rédaction ne laisse jamais un client sans post ni sans explication.

-- Après un échec, nouvel essai automatique espacé ; un clic sur « Réessayer » remet à zéro.
ALTER TABLE workspaces
  ADD COLUMN generation_retry_at timestamptz,
  ADD COLUMN generation_failures int NOT NULL DEFAULT 0 CHECK (generation_failures >= 0);

-- GEN-13, VAL-11 : un post nourri par un article, ou dont une consigne cachée a été repérée,
-- reste à valider par une personne, même si son titulaire a activé « publier sans me demander ».
ALTER TABLE posts ADD COLUMN needs_human_review boolean NOT NULL DEFAULT false;

-- GEN-07 : une reprise échouée est retentée plus tard, à intervalles croissants.
ALTER TABLE posts ADD COLUMN rework_retry_at timestamptz;

-- IDE-06 : idem pour une demande de post.
ALTER TABLE post_requests ADD COLUMN retry_at timestamptz;

-- Plafond de dépenses atteint ou clé refusée chez le fournisseur d'IA : les tâches d'IA de
-- tous les clients attendent, sans rien perdre, et l'éditeur est alerté. Une seule ligne.
CREATE TABLE ai_service_hold (
  id         smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  reason     text NOT NULL CHECK (reason IN ('quota', 'auth')),
  detail     text NOT NULL,
  since      timestamptz NOT NULL,
  until      timestamptz NOT NULL,
  alerted_at timestamptz
);
ALTER TABLE ai_service_hold ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_service_hold TO app_worker;
-- Les écrans disent seulement que la rédaction est retardée, et jusqu'à quand.
GRANT SELECT (reason, until) ON ai_service_hold TO app_web;
CREATE POLICY ai_service_hold_read ON ai_service_hold FOR SELECT TO app_web USING (true);

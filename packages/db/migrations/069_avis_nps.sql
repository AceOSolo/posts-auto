-- M8 (docs/cadrage/02-ce-qui-manque.md) : avis du client à 30 jours (« Recommanderiez-vous Rostra ? »,
-- de 0 à 10). Demandé au propriétaire de l'organisation, au plus une fois par trimestre.

CREATE TABLE nps_responses (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  user_id    uuid REFERENCES users ON DELETE SET NULL,
  -- null : la personne a choisi « Plus tard ».
  score      smallint CHECK (score BETWEEN 0 AND 10),
  comment    text CHECK (length(comment) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX nps_responses_org_idx ON nps_responses (org_id, created_at);

-- Réservé au système : l'application web passe par les services (asSystem).
ALTER TABLE nps_responses ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON nps_responses TO app_worker;

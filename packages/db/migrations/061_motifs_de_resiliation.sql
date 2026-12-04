-- M13 (docs/cadrage/02-ce-qui-manque.md) : avant d'ouvrir le portail de résiliation, le
-- propriétaire indique son motif ; Rostra lui propose une solution adaptée. Les motifs servent
-- au back-office (page Croissance) à comprendre pourquoi les clients partent.

CREATE TABLE cancellation_feedback (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  user_id    uuid REFERENCES users ON DELETE SET NULL,
  reason     text NOT NULL CHECK (reason IN ('trop_cher', 'pas_de_resultats', 'textes_a_retoucher', 'plus_le_temps', 'autre_outil', 'arret_activite', 'autre')),
  comment    text CHECK (length(comment) <= 1000),
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cancellation_feedback_at_idx ON cancellation_feedback (at);

-- Réservé au système : l'application web passe par les services (asSystem).
ALTER TABLE cancellation_feedback ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON cancellation_feedback TO app_worker;

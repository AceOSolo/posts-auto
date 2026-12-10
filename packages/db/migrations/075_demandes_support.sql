-- M14 (docs/cadrage/02-ce-qui-manque.md, décision D7) : formulaire de contact du support, dans
-- Mon compte › Support, pour tous les membres d'un espace. La demande part par e-mail au support de
-- Rostra, ou à l'agence quand la personne est le contact d'un client d'agence (marque blanche).
-- Les demandes adressées à Rostra se traitent dans le back-office (Supervision).
-- Supprimer son compte supprime ses demandes.

CREATE TABLE support_requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  topic        text NOT NULL CHECK (topic IN ('question', 'probleme', 'facturation', 'idee')),
  message      text NOT NULL CHECK (length(btrim(message)) BETWEEN 1 AND 4000),
  routed_to    text NOT NULL CHECK (routed_to IN ('rostra', 'agence')),
  handled_at   timestamptz,
  handled_by   uuid REFERENCES users ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_requests_open_idx ON support_requests (created_at) WHERE handled_at IS NULL AND routed_to = 'rostra';
CREATE INDEX support_requests_user_idx ON support_requests (user_id, created_at);

-- Réservé au système : l'application web passe par les services (asSystem).
ALTER TABLE support_requests ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON support_requests TO app_worker;

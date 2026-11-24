-- Chez une agence abonnée, chaque compte LinkedIn connecté s'ajoute à sa facture : un contact
-- client demande, le propriétaire décide. L'accord vaut pour un seul nouveau compte.
ALTER TABLE workspace_members
  ADD COLUMN connection_requested_at timestamptz,
  ADD COLUMN connection_approved_at timestamptz,
  ADD COLUMN connection_approved_by uuid REFERENCES users ON DELETE SET NULL;

-- Les demandes en attente d'un espace, affichées à son propriétaire.
CREATE INDEX workspace_members_connection_requests_idx ON workspace_members (workspace_id)
  WHERE connection_requested_at IS NOT NULL AND connection_approved_at IS NULL;

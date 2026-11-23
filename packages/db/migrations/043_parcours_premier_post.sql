-- Du compte neuf au premier post, sans blocage ni perte.

-- ONB-04 : la ligne éditoriale en cours de relecture. Elle survit à un rechargement et à un
-- retour le lendemain ; rien n'est appliqué aux rédactions avant validation.
ALTER TABLE workspaces ADD COLUMN editorial_draft jsonb;

-- Garde-fous d'envoi : un même formulaire ne produit son effet qu'une fois (double clic,
-- renvoi du navigateur), et un même appel à l'IA n'est pas lancé deux fois en parallèle.
-- `key` commence par l'identifiant de la personne pour les envois faits sous son identité.
CREATE TABLE action_guards (
  key        text PRIMARY KEY,
  user_id    uuid REFERENCES users ON DELETE CASCADE,
  result     text,
  expires_at timestamptz NOT NULL
);
CREATE INDEX action_guards_expiry_idx ON action_guards (expires_at);
CREATE INDEX action_guards_user_idx ON action_guards (user_id);

ALTER TABLE action_guards ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON action_guards TO app_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON action_guards TO app_web;
CREATE POLICY action_guards_own ON action_guards FOR ALL TO app_web
  USING (user_id = app.current_user_id())
  WITH CHECK (user_id = app.current_user_id());

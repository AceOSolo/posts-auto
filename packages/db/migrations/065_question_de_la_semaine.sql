-- M3 (docs/cadrage/02-ce-qui-manque.md) : la question de la semaine. Chaque lundi, le titulaire
-- d'un profil reçoit une question précise ; sa réponse devient une idée retenue pour son compte.
-- Une ligne n'existe qu'une fois la question traitée (répondue ou écartée).

CREATE TABLE weekly_prompts (
  account_id   uuid NOT NULL,
  workspace_id uuid NOT NULL,
  -- Lundi de la semaine (UTC).
  week         date NOT NULL CHECK (extract(isodow FROM week) = 1),
  question     text NOT NULL CHECK (length(question) BETWEEN 1 AND 300),
  idea_id      uuid REFERENCES ideas ON DELETE SET NULL,
  answered_at  timestamptz,
  dismissed_at timestamptz,
  answered_by  uuid REFERENCES users ON DELETE SET NULL,
  PRIMARY KEY (account_id, week),
  FOREIGN KEY (account_id, workspace_id) REFERENCES social_accounts (id, workspace_id) ON DELETE CASCADE
);

SELECT app.protect_workspace_table('weekly_prompts', 'SELECT, INSERT, UPDATE');

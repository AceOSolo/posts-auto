-- M17 (docs/cadrage/02-ce-qui-manque.md) : connecteur MCP. Un assistant (Claude, ChatGPT…)
-- s'inscrit tout seul (OAuth, enregistrement dynamique), puis une personne l'autorise sur un
-- espace. L'assistant agit alors avec les droits de cette personne : lire les comptes et les
-- posts, demander un post ou proposer une idée. Il ne valide ni ne publie jamais rien.
-- Seules les empreintes des secrets, codes et jetons sont gardées.

CREATE TABLE mcp_clients (
  id            text PRIMARY KEY CHECK (id ~ '^rc_[A-Za-z0-9_-]{22}$'),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  redirect_uris text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 5),
  secret_hash   text CHECK (secret_hash IS NULL OR length(secret_hash) = 64),
  auth_method   text NOT NULL CHECK (auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((auth_method = 'none') = (secret_hash IS NULL))
);
CREATE INDEX mcp_clients_created_idx ON mcp_clients (created_at);

-- Code d'autorisation : à usage unique, 10 minutes, lié au défi PKCE (S256).
CREATE TABLE mcp_codes (
  code_hash      text PRIMARY KEY CHECK (length(code_hash) = 64),
  client_id      text NOT NULL REFERENCES mcp_clients ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  workspace_id   uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mcp_codes_expires_idx ON mcp_codes (expires_at);

-- Autorisation donnée : jeton d'accès d'une heure, jeton de renouvellement de 30 jours, tous
-- deux remplacés à chaque renouvellement. Révocable depuis « Mon compte ».
CREATE TABLE mcp_grants (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id          text NOT NULL REFERENCES mcp_clients ON DELETE CASCADE,
  user_id            uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  workspace_id       uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  access_hash        text NOT NULL UNIQUE CHECK (length(access_hash) = 64),
  access_expires_at  timestamptz NOT NULL,
  refresh_hash       text NOT NULL UNIQUE CHECK (length(refresh_hash) = 64),
  refresh_expires_at timestamptz NOT NULL,
  last_used_at       timestamptz,
  revoked_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mcp_grants_user_idx ON mcp_grants (user_id) WHERE revoked_at IS NULL;

-- Réservé au système : l'application web passe par les services (asSystem).
ALTER TABLE mcp_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_grants ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_clients, mcp_codes, mcp_grants TO app_worker;

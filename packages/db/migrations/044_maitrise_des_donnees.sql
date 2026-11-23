-- Maîtrise de ses données : suppression différée (organisation, espace, personne), purge
-- après résiliation ou essai abandonné, preuve d'acceptation des conditions, changement
-- d'adresse e-mail confirmé.

-- Organisation : date de suppression programmée, motif et préavis déjà envoyés.
-- « demande » : fermeture demandée par le propriétaire, annulable jusqu'à la date.
-- Les autres motifs suivent la durée publiée (90 jours après la fin) et disparaissent d'eux-mêmes
-- si l'organisation se réabonne.
ALTER TABLE organizations
  ADD COLUMN erasure_due_at          timestamptz,
  ADD COLUMN erasure_reason          text CHECK (erasure_reason IN ('demande', 'resiliation', 'essai', 'impaye')),
  ADD COLUMN erasure_notices         text[] NOT NULL DEFAULT '{}',
  ADD COLUMN erasure_last_notice_at  timestamptz,
  ADD COLUMN closure_requested_by    uuid REFERENCES users ON DELETE SET NULL,
  ADD COLUMN closure_previous_status text CHECK (closure_previous_status IN ('active', 'past_due', 'suspended')),
  ADD CONSTRAINT organizations_erasure_complete CHECK ((erasure_due_at IS NULL) = (erasure_reason IS NULL));
CREATE INDEX organizations_erasure_idx ON organizations (erasure_due_at) WHERE erasure_due_at IS NOT NULL;

-- Pendant une fermeture demandée, un événement de paiement tardif ne remet pas le service en route.
CREATE FUNCTION app.keep_closing_org_closed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.erasure_reason = 'demande' THEN
    NEW.status := 'closed';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER organizations_keep_closed BEFORE UPDATE ON organizations
  FOR EACH ROW EXECUTE FUNCTION app.keep_closing_org_closed();

-- Espace (un client d'agence) : suppression différée, annulable.
ALTER TABLE workspaces
  ADD COLUMN deletion_due_at          timestamptz,
  ADD COLUMN deletion_requested_by    uuid REFERENCES users ON DELETE SET NULL,
  ADD COLUMN deletion_previous_status text CHECK (deletion_previous_status IN ('active', 'paused')),
  ADD COLUMN deletion_notices         text[] NOT NULL DEFAULT '{}';
CREATE INDEX workspaces_deletion_idx ON workspaces (deletion_due_at) WHERE deletion_due_at IS NOT NULL;

-- Personne : suppression différée, annulable. Ses profils sont mis en pause pendant le délai ;
-- ceux-là seuls reprennent si elle annule.
ALTER TABLE users
  ADD COLUMN deletion_due_at          timestamptz,
  ADD COLUMN deletion_notices         text[] NOT NULL DEFAULT '{}',
  ADD COLUMN deletion_paused_accounts uuid[] NOT NULL DEFAULT '{}';
CREATE INDEX users_deletion_idx ON users (deletion_due_at) WHERE deletion_due_at IS NOT NULL;

-- Preuve d'acceptation des CGU et des CGV : quel texte, quelle version, quand, à quelle occasion.
-- La preuve survit à la suppression de la personne ou de l'organisation, sans donnée identifiante.
CREATE TABLE terms_acceptances (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     uuid REFERENCES users ON DELETE SET NULL,
  org_id      uuid REFERENCES organizations ON DELETE SET NULL,
  document    text NOT NULL CHECK (document IN ('cgu', 'cgv')),
  version     text NOT NULL CHECK (length(btrim(version)) > 0),
  context     text NOT NULL CHECK (context IN ('inscription', 'souscription')),
  accepted_at timestamptz NOT NULL,
  ip          inet
);
CREATE INDEX terms_acceptances_user_idx ON terms_acceptances (user_id, document, version);
CREATE INDEX terms_acceptances_org_idx ON terms_acceptances (org_id, document, version);
ALTER TABLE terms_acceptances ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON terms_acceptances TO app_worker;
GRANT USAGE, SELECT ON SEQUENCE terms_acceptances_id_seq TO app_worker;

-- L'acceptation est donnée à la demande d'inscription, avant que le compte n'existe.
ALTER TABLE signup_requests
  ADD COLUMN terms_version     text,
  ADD COLUMN terms_accepted_at timestamptz;

-- Changement d'adresse e-mail : confirmé depuis la nouvelle adresse. Seule l'empreinte est stockée.
CREATE TABLE email_change_requests (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  new_email  citext NOT NULL CHECK (new_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX email_change_requests_user_idx ON email_change_requests (user_id, created_at);
ALTER TABLE email_change_requests ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON email_change_requests TO app_worker;

-- Double authentification : changer de téléphone sans passer par un état sans protection.
-- Le nouveau secret attend sa confirmation ici ; l'ancien reste valable jusque-là.
ALTER TABLE user_totp
  ADD COLUMN pending_secret_encrypted bytea,
  ADD COLUMN pending_created_at       timestamptz;

-- Matrice 3.3 : un lecteur ne valide pas. Les délégations déjà posées sur un lecteur tombent.
DELETE FROM account_delegates d
USING workspace_members m
WHERE m.workspace_id = d.workspace_id AND m.user_id = d.user_id AND m.role = 'viewer';

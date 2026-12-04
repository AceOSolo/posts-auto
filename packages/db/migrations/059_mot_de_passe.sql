-- Mot de passe facultatif, choisi par la personne dans Mon compte : connexion sans attendre
-- d'e-mail. Le lien reste toujours possible (oubli du mot de passe).

-- Seule l'empreinte est conservée (scrypt, sel propre à chaque mot de passe).
CREATE TABLE user_passwords (
  user_id       uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  password_hash text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Essais manqués, pour la limite de débit (par adresse et par adresse IP).
CREATE TABLE password_login_failures (
  email      citext NOT NULL,
  ip         text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX password_login_failures_email_idx ON password_login_failures (email, created_at);
CREATE INDEX password_login_failures_ip_idx ON password_login_failures (ip, created_at);

-- Réservé au système : l'application web passe par les services (asSystem).
ALTER TABLE user_passwords ENABLE ROW LEVEL SECURITY;
ALTER TABLE password_login_failures ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON user_passwords, password_login_failures TO app_worker;

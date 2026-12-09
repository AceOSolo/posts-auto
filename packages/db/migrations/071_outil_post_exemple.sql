-- M16, outil 3 (docs/cadrage/02-ce-qui-manque.md) : sur le site public, un post d'exemple rédigé à
-- partir du site d'une entreprise, sans compte. L'adresse IP n'est gardée que sous forme
-- d'empreinte, pour limiter l'usage ; le résultat reste consultable 7 jours.

CREATE TABLE public_sample_runs (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ip_hash    text NOT NULL CHECK (length(ip_hash) = 64),
  website    text NOT NULL CHECK (length(website) <= 300),
  company    text CHECK (length(company) <= 120),
  body       text NOT NULL CHECK (length(body) <= 5000),
  cost_usd   numeric(10, 6) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX public_sample_runs_ip_idx ON public_sample_runs (ip_hash, created_at);
CREATE INDEX public_sample_runs_created_idx ON public_sample_runs (created_at);

-- Réservé au système : l'application web passe par les services (asSystem).
ALTER TABLE public_sample_runs ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public_sample_runs TO app_worker;

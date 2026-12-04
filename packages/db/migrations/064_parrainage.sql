-- M15 (docs/cadrage/02-ce-qui-manque.md) : parrainage. Chaque organisation a un lien personnel ;
-- l'entreprise qui s'inscrit par ce lien est rattachée à son parrain. Quand elle paie son premier
-- mois, le parrainage est « qualifié » : un mois est offert aux deux, crédité par l'éditeur.

ALTER TABLE organizations ADD COLUMN referral_code text UNIQUE CHECK (referral_code ~ '^[a-z0-9]{8}$');
ALTER TABLE signup_requests ADD COLUMN referral_code text CHECK (referral_code ~ '^[a-z0-9]{8}$');

CREATE TABLE referrals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  -- Une organisation n'a qu'un parrain.
  referred_org_id uuid NOT NULL UNIQUE REFERENCES organizations ON DELETE CASCADE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- Premier mois payé par l'organisation parrainée.
  qualified_at    timestamptz,
  -- Mois offerts crédités aux deux par l'éditeur (back-office).
  credited_at     timestamptz,
  credited_by     uuid REFERENCES users ON DELETE SET NULL,
  CHECK (referrer_org_id <> referred_org_id)
);
CREATE INDEX referrals_referrer_idx ON referrals (referrer_org_id);

-- Réservé au système : l'application web passe par les services (asSystem).
ALTER TABLE referrals ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON referrals TO app_worker;

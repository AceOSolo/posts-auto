-- M6 / NOT-02 (docs/cadrage/02-ce-qui-manque.md) : notifications sur le téléphone, par
-- l'application installée (Web Push). Chaque appareil qui accepte les notifications enregistre
-- son point d'envoi ; une notification de l'application d'un type choisi y est aussi poussée.

CREATE TABLE push_subscriptions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  -- Adresse fournie par le navigateur (Apple, Google, Mozilla) : unique par appareil.
  endpoint        text NOT NULL UNIQUE CHECK (endpoint ~ '^https://' AND length(endpoint) <= 2000),
  p256dh          text NOT NULL CHECK (length(p256dh) <= 200),
  auth            text NOT NULL CHECK (length(auth) <= 100),
  device_label    text CHECK (length(device_label) <= 200),
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_success_at timestamptz,
  failures        integer NOT NULL DEFAULT 0
);
CREATE INDEX push_subscriptions_user_idx ON push_subscriptions (user_id);

-- Notification de l'application déjà poussée sur les appareils de la personne.
ALTER TABLE notifications ADD COLUMN pushed_at timestamptz;
CREATE INDEX notifications_to_push_idx ON notifications (created_at) WHERE channel = 'in_app' AND pushed_at IS NULL;

-- Réservé au système : l'application web passe par les services (asSystem).
ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscriptions TO app_worker;

-- Revue du 10/12.
-- 1. Date de début de la pause. Une reprise anticipée qui suit un renouvellement tombé pendant la
--    pause (facture annulée chez Stripe) refacture tout de suite, sinon la période en cours
--    resterait offerte.
-- 2. Premier paiement reçu de l'organisation : un parrainage n'est qualifié qu'après un vrai
--    règlement (un abonnement « incomplete_expired » arrive résilié sans avoir jamais été payé).

ALTER TABLE subscriptions ADD COLUMN paused_at timestamptz;
ALTER TABLE subscriptions ADD COLUMN first_paid_at timestamptz;

UPDATE subscriptions SET first_paid_at = current_period_start WHERE status IN ('active', 'past_due', 'unpaid');

-- M13 (docs/cadrage/02-ce-qui-manque.md) : mettre l'abonnement en pause de 1 à 3 mois plutôt que
-- résilier. Pendant la pause, ni rédaction ni publication, rien n'est facturé (prélèvement
-- suspendu chez Stripe), les données sont gardées ; la reprise est automatique à la date prévue.

ALTER TABLE subscriptions ADD COLUMN paused_until timestamptz;

-- Mise en vente : quantité déjà payée sur la période et relances de fin d'essai.

-- Comptes déjà payés sur la période en cours. Un compte retiré puis rétabli dans la même
-- période n'est pas facturé deux fois : seul ce qui dépasse cette quantité est au prorata.
ALTER TABLE subscriptions ADD COLUMN paid_quantity int CHECK (paid_quantity IS NULL OR paid_quantity >= 0);
UPDATE subscriptions SET paid_quantity = quantity;

-- Relances de fin d'essai déjà envoyées, sous la forme « étape:date de fin ». Une
-- prolongation de l'essai change la date : les relances repartent pour la nouvelle échéance.
ALTER TABLE organizations ADD COLUMN trial_reminders_sent text[] NOT NULL DEFAULT '{}';

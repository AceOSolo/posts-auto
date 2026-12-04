-- D2 (docs/cadrage/02-ce-qui-manque.md), décision du 04/12/2026 : « Publier sans me demander »
-- (VAL-11) est retiré. La politique IA de LinkedIn pour les développeurs interdit de publier un
-- contenu généré par IA sans intervention de la personne. Les accords déjà donnés sont retirés :
-- la rédaction ne valide plus rien seule. Un post déjà validé automatiquement garde sa validation,
-- donnée sous l'accord en vigueur.

UPDATE account_consents SET revoked_at = now() WHERE kind = 'auto_validate' AND revoked_at IS NULL;

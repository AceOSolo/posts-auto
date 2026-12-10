-- Revue du 10/12 (M4) : identifiant LinkedIn de la vidéo déjà envoyée pour ce post. Un nouvel
-- essai de publication la reprend au lieu de renvoyer jusqu'à 200 Mo, et laisse à LinkedIn le
-- temps de la traiter.

ALTER TABLE post_media ADD COLUMN linkedin_urn text CHECK (linkedin_urn LIKE 'urn:li:%');
ALTER TABLE post_media ADD COLUMN linkedin_urn_at timestamptz;

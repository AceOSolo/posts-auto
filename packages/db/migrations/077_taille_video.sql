-- M4 : une vidéo MP4 pèse jusqu'à 200 Mo (limite vérifiée à l'envoi, MAX_VIDEO_BYTES).
-- La limite de 10 Mo (SEC-07) reste celle des images et des documents.

ALTER TABLE media_assets DROP CONSTRAINT media_assets_bytes_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_bytes_check
  CHECK (bytes > 0 AND (bytes <= 10485760 OR (mime = 'video/mp4' AND bytes <= 209715200)));

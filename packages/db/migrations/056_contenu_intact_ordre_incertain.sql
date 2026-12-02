-- « Publier sans me demander » ne prend que ce que la rédaction a produit, tel quel. Un visuel
-- suspendu laisse la personne décider. Un ordre de publication n'est jamais envoyé deux fois.

-- Vrai seulement quand la rédaction a écrit le post et ses médias dans sa propre transaction, et
-- que rien n'y a touché depuis. Par défaut faux : un post dont l'origine n'est pas prouvée
-- attend une personne, y compris ceux qui existent déjà.
ALTER TABLE posts ADD COLUMN content_pristine boolean NOT NULL DEFAULT false;

-- Le texte retenu ou le premier commentaire change : le contenu n'est plus celui de la rédaction.
CREATE FUNCTION app.post_content_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.current_version_id IS DISTINCT FROM OLD.current_version_id
     OR NEW.first_comment IS DISTINCT FROM OLD.first_comment THEN
    NEW.content_pristine := false;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER posts_content_changed BEFORE UPDATE OF current_version_id, first_comment ON posts
  FOR EACH ROW EXECUTE FUNCTION app.post_content_changed();

-- Toute écriture sur les versions, les médias ou une demande de visuel, quelle qu'en soit la voie.
-- La rédaction pose la marque en dernier, une fois son texte et son visuel enregistrés.
CREATE FUNCTION app.post_part_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  target uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    target := OLD.post_id;
  ELSE
    target := NEW.post_id;
  END IF;
  UPDATE posts SET content_pristine = false WHERE id = target AND content_pristine;
  RETURN NULL;
END;
$$;
CREATE TRIGGER post_versions_content_changed AFTER INSERT OR UPDATE OR DELETE ON post_versions
  FOR EACH ROW EXECUTE FUNCTION app.post_part_changed();
CREATE TRIGGER post_media_content_changed AFTER INSERT OR UPDATE OR DELETE ON post_media
  FOR EACH ROW EXECUTE FUNCTION app.post_part_changed();
CREATE TRIGGER visual_tasks_content_changed AFTER INSERT OR UPDATE ON visual_tasks
  FOR EACH ROW EXECUTE FUNCTION app.post_part_changed();

-- La préparation du visuel est suspendue (IA indisponible) : la personne peut garder l'image.
ALTER TABLE visual_tasks ADD COLUMN held_at timestamptz;

-- L'ordre de publication : « sending » est inscrit et validé avant l'appel au fournisseur ;
-- « unknown » : on ne sait pas s'il est parti, il n'est jamais renvoyé sans décision humaine.
ALTER TABLE notifications DROP CONSTRAINT notifications_delivery_status_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_delivery_status_check
  CHECK (delivery_status IN ('sent', 'skipped', 'failed', 'sending', 'unknown'));

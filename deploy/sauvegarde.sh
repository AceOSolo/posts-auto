#!/bin/sh
# Sauvegarde quotidienne (heure BACKUP_HOUR, UTC), dans le volume /backups :
# - base PostgreSQL : un fichier par jour (format custom, restaurable avec pg_restore),
#   BACKUP_KEEP_DAYS jours gardés ;
# - médias : une seule copie miroir, complétée chaque nuit des nouveaux fichiers (medias/).
#   Un média supprimé passe dans medias-supprimes/, gardé BACKUP_KEEP_DAYS jours.
# Le disque est mesuré toutes les 5 minutes. Le dernier succès et le taux de remplissage sont
# notés en base : /sante/stockage passe en erreur si la sauvegarde date ou si le disque se remplit.
#
# Lancer une sauvegarde tout de suite : docker compose -f compose.prod.yaml exec backup sh /usr/local/bin/sauvegarde.sh now
#
# Chaque étape est contrôlée explicitement : appelée à gauche de « || », une fonction ignore
# « set -e ». Un échec n'écrit aucune copie définitive et ne purge jamais les anciennes.
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
MEDIA_DIR="${MEDIA_DIR:-/data/media}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
DISK_ALERT_PERCENT="${DISK_ALERT_PERCENT:-80}"

# Signe de vie en base. Son échec est journalisé, sans invalider une sauvegarde réussie.
heartbeat() {
  psql -v ON_ERROR_STOP=1 -q -c "insert into system_heartbeats (name, beat_at, value) values ('$1', now(), $2) on conflict (name) do update set beat_at = excluded.beat_at, value = excluded.value" >/dev/null 2>&1 \
    || echo "{\"event\":\"battement_en_echec\",\"nom\":\"$1\"}"
}

check_disk() {
  percent=$(df -P "$BACKUP_DIR" | awk 'NR==2 { gsub("%", "", $5); print $5 }')
  case "$percent" in
    ''|*[!0-9]*)
      echo '{"event":"disque_illisible"}'
      return 0
      ;;
  esac
  heartbeat disque "$percent"
  if [ "$percent" -ge "$DISK_ALERT_PERCENT" ]; then
    echo "{\"event\":\"disque_presque_plein\",\"pourcentage\":$percent}"
  fi
}

# Copie les fichiers nouveaux ou modifiés ; écrit dans un fichier temporaire, puis renomme.
sync_medias() {
  mkdir -p "$BACKUP_DIR/medias" "$BACKUP_DIR/medias-supprimes" || return 1
  [ -d "$MEDIA_DIR" ] || return 1

  (cd "$MEDIA_DIR" && find . -type f) | while IFS= read -r file; do
    source="$MEDIA_DIR/$file"
    target="$BACKUP_DIR/medias/$file"
    if [ ! -e "$target" ] || [ "$source" -nt "$target" ]; then
      mkdir -p "$(dirname "$target")" || exit 1
      cp -p "$source" "$target.tmp" || { rm -f "$target.tmp"; exit 1; }
      mv "$target.tmp" "$target" || exit 1
    fi
  done || return 1

  # Fichiers disparus de la source : mis de côté, datés du jour de leur suppression.
  (cd "$BACKUP_DIR/medias" && find . -type f) | while IFS= read -r file; do
    if [ ! -e "$MEDIA_DIR/$file" ]; then
      removed="$BACKUP_DIR/medias-supprimes/$file"
      mkdir -p "$(dirname "$removed")" || exit 1
      mv "$BACKUP_DIR/medias/$file" "$removed" || exit 1
      touch "$removed" || exit 1
    fi
  done || return 1
}

purge_old() {
  find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'base-*.dump' -o -name 'medias-*.tar.gz' \) -mtime "+$KEEP_DAYS" -delete || return 1
  find "$BACKUP_DIR/medias-supprimes" -type f -mtime "+$KEEP_DAYS" -delete || return 1
  find "$BACKUP_DIR/medias-supprimes" -mindepth 1 -type d -empty -delete || return 1
}

run_backup() {
  stamp=$(date -u +%Y%m%d-%H%M%S)
  base="$BACKUP_DIR/base-$stamp.dump"

  if ! pg_dump --format=custom --no-owner --file="$base.tmp"; then
    rm -f "$base.tmp"
    return 1
  fi
  if ! pg_restore --list "$base.tmp" >/dev/null; then
    rm -f "$base.tmp"
    return 1
  fi
  if ! sync_medias; then
    rm -f "$base.tmp"
    return 1
  fi
  if ! mv "$base.tmp" "$base"; then
    rm -f "$base.tmp"
    return 1
  fi

  purge_old || return 1
  heartbeat sauvegarde null
  echo "{\"event\":\"sauvegarde\",\"at\":\"$stamp\",\"base\":\"base-$stamp.dump\",\"medias\":\"medias/\"}"
}

if [ "${1:-}" = "now" ]; then
  if ! run_backup; then
    echo '{"event":"sauvegarde_en_echec"}'
    exit 1
  fi
  check_disk
  exit 0
fi

last_day=""
while true; do
  check_disk || true
  today=$(date -u +%Y%m%d)
  if [ "$today" != "$last_day" ] && [ "$(date -u +%H)" = "$(printf '%02d' "${BACKUP_HOUR:-3}")" ]; then
    if run_backup; then
      last_day="$today"
    else
      echo '{"event":"sauvegarde_en_echec"}'
    fi
  fi
  sleep 300
done

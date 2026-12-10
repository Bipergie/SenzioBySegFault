#!/usr/bin/env bash
set -euo pipefail
umask 077

bundle=$1
stack=$2
action=$3
release=$4
previous=${5:-none}
expected_pending=${6:-none}
[[ "$stack" == app || "$stack" == turn ]]
[[ "$release" =~ ^[0-9]+-[0-9]+$ ]]
[[ "$previous" == none || "$previous" =~ ^[0-9]+-[0-9]+$ ]]
[[ "$expected_pending" == none || "$expected_pending" =~ ^[0-9]+-[0-9]+$ ]]

root="${SENZIO_DEPLOY_ROOT:-/opt/senzio}/$stack"
state="$root/deployment-state"
install -d -m 0700 "$root"
exec 9>"$root/deployment.lock"
flock -w 180 9

read_state() {
  if [[ -f "$state" ]]; then
    cat "$state"
  else
    printf 'none none\n'
  fi
}

write_state() {
  printf '%s %s\n' "$1" "$2" > "$state.tmp"
  mv -f -- "$state.tmp" "$state"
}

case "$action" in
  state|begin|commit|clear)
    [[ "$stack" == app ]]
    read -r last pending < <(read_state)
    case "$action" in
      state) printf '%s %s\n' "$last" "$pending" ;;
      begin)
        [[ "$last" == "$previous" && "$pending" == "$expected_pending" ]]
        write_state "$last" "$release"
        ;;
      commit)
        [[ "$pending" == "$release" ]]
        write_state "$release" none
        ;;
      clear)
        [[ "$pending" == "$release" && "$last" == "$previous" ]]
        write_state "$last" none
        ;;
    esac
    exit
    ;;
esac

install_prerequisites() {
  if ! command -v jq >/dev/null || ! command -v openssl >/dev/null ||
    ! command -v curl >/dev/null || ! docker compose version >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get -o DPkg::Lock::Timeout=120 update
    apt-get -o DPkg::Lock::Timeout=120 install -y --no-install-recommends ca-certificates curl jq openssl
    if ! docker compose version >/dev/null 2>&1; then
      install -m 0755 -d /etc/apt/keyrings
      curl --fail --silent --show-error --location https://download.docker.com/linux/debian/gpg \
        -o /etc/apt/keyrings/docker.asc
      chmod a+r /etc/apt/keyrings/docker.asc
      echo 'deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable' \
        > /etc/apt/sources.list.d/senzio-docker.list
      apt-get -o DPkg::Lock::Timeout=120 update
      apt-get -o DPkg::Lock::Timeout=120 install -y --no-install-recommends docker-ce docker-compose-plugin
    fi
  fi
  systemctl enable --now docker
}

prepare_observability_disk() {
  local device=/dev/disk/by-id/google-senzio-observability
  local directory=/mnt/senzio/observability
  local unit=mnt-senzio-observability.mount
  local attempt disk_number signatures

  for attempt in {1..15}; do
    if disk_number=$(lsblk --nodeps --noheadings --raw --output MAJ:MIN "$device" 2>/dev/null) && [[ -n "$disk_number" ]]; then
      break
    fi
    sleep 2
  done
  if [[ -z "$disk_number" ]]; then
    echo "Le disque dédié d’observabilité est introuvable." >&2
    return 1
  fi
  install -d -m 0755 "$directory"
  if ! mountpoint -q "$directory"; then
    signatures=$(wipefs --no-act --noheadings --output TYPE "$device")
    # Seul le disque dédié identifié par GCE et encore vierge est initialisé.
    if [[ -z "$signatures" ]]; then
      mkfs.ext4 -L senzio-obs "$device"
    fi
    if [[ $(blkid -p -s TYPE -o value "$device") != ext4 ]]; then
      echo "Le disque d’observabilité doit être formaté en ext4." >&2
      return 1
    fi
  fi

  cat > "$bundle/$unit" <<'UNIT'
[Unit]
Description=Disque d’observabilité Senzio
Before=docker.service
JobTimeoutSec=45s

[Mount]
What=/dev/disk/by-id/google-senzio-observability
Where=/mnt/senzio/observability
Type=ext4
Options=nodev,nosuid,noexec

[Install]
WantedBy=local-fs.target
UNIT
  install -m 0644 "$bundle/$unit" "/etc/systemd/system/$unit"
  systemctl daemon-reload
  systemctl enable --now "$unit"
  if [[ $(findmnt -rn -o MAJ:MIN,FSTYPE --mountpoint "$directory") != "$disk_number ext4" ]]; then
    echo "Le disque dédié d’observabilité n’est pas monté à l’emplacement attendu." >&2
    return 1
  fi
  install -d -m 0750 -o 10001 -g 0 "$directory/loki"
  install -d -m 1777 "$directory/jaeger" # Monté sur /tmp dans l’image Jaeger.
}

if [[ "$action" == prepare ]]; then
  install_prerequisites
  if [[ "$previous" == none ]]; then
    running=$(docker ps --quiet --filter "label=com.docker.compose.project=senzio-$stack")
    if [[ -n "$running" ]]; then
      echo "Stack $stack active sans version validée dans le journal. Reprise manuelle requise." >&2
      exit 1
    fi
  fi
  release_dir="$root/releases/$release"
  install -d -m 0700 "$release_dir"
  install -m 0600 "$bundle/compose.env" "$bundle/docker-compose.yml" "$release_dir/"
  if [[ "$stack" == app ]]; then
    prepare_observability_disk
    cp -R "$bundle/grafana" "$release_dir/"
    chmod -R a+rX "$release_dir/grafana"
  fi
fi

select_release() {
  local dir="$root/releases/$1"
  env_file="$dir/compose.env"
  [[ -s "$env_file" && -s "$dir/docker-compose.yml" ]] || {
    echo "Version $1 absente sur $stack." >&2
    return 1
  }
  compose=(docker compose --env-file "$env_file" -f "$dir/docker-compose.yml")
}

read_secret() {
  local secret=$1 version=$2 value
  [[ "$version" =~ ^[1-9][0-9]*$ ]] || return 1
  value=$(curl --fail --silent --show-error --retry 5 --retry-all-errors \
    -H "Authorization: Bearer $token" \
    "https://secretmanager.googleapis.com/v1/projects/$project/secrets/$secret/versions/$version:access" |
    jq -er '.payload.data' | base64 --decode) || return 1
  [[ "$value" =~ ^[a-fA-F0-9]{64}$ ]] || {
    echo "Le secret $secret v$version doit contenir 64 caractères hexadécimaux." >&2
    return 1
  }
  printf '%s' "$value"
}

load_secrets() {
  local project turn_version message_key_version
  project=$(sed -n 's/^GCP_PROJECT=//p' "$env_file")
  turn_version=$(sed -n 's/^TURN_SECRET_VERSION=//p' "$env_file")
  [[ "$project" =~ ^[a-z][a-z0-9-]+$ ]]

  token=$(curl --fail --silent --show-error --retry 3 -H 'Metadata-Flavor: Google' \
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token' |
    jq -er '.access_token')
  TURN_HMAC_SECRET=$(read_secret senzio-turn-hmac "$turn_version")
  MESSAGE_ENCRYPTION_KEY=
  if [[ "$stack" == app ]] && grep -q '^MESSAGE_ENCRYPTION_KEY_VERSION=' "$env_file"; then
    message_key_version=$(sed -n 's/^MESSAGE_ENCRYPTION_KEY_VERSION=//p' "$env_file")
    MESSAGE_ENCRYPTION_KEY=$(read_secret senzio-message-encryption-key "$message_key_version")
  fi
  export TURN_HMAC_SECRET MESSAGE_ENCRYPTION_KEY
}

pull_images() {
  export DOCKER_CONFIG="$bundle/docker-config"
  if [[ "$stack" == app ]]; then
    local registry
    registry=$(sed -n 's/^GCP_REGISTRY=//p' "$env_file")
    printf '%s' "$token" |
      docker login --username oauth2accesstoken --password-stdin "$registry"
  fi
  "${compose[@]}" --profile '*' config --images | while IFS= read -r image; do
    [[ "$image" =~ @sha256:[a-f0-9]{64}$ ]] || {
      echo "Image sans digest sur $stack." >&2
      exit 1
    }
  done
  "${compose[@]}" pull --policy missing
}

check_database() {
  "${compose[@]}" run --rm --no-deps -T --pull never -e "SQL_CHECK_HOST=$1" -e "SQL_CHECK_MODE=${2:-application}" backend \
    node --input-type=module -e '
      import { accessSync } from "node:fs";
      import { setTimeout as sleep } from "node:timers/promises";
      import pg from "pg";

      accessSync("dist/db/migrate-cli.js");
      const url = new URL(process.env.DATABASE_URL);
      url.hostname = process.env.SQL_CHECK_HOST;
      for (let attempt = 1; ; attempt++) {
        const client = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 2500 });
        let connected = false;
        try {
          await client.connect();
          connected = true;
          const { rows } = await client.query("SELECT to_regclass($1) IS NOT NULL AS encrypted", ["chiffrement_messages"]);
          if (process.env.SQL_CHECK_MODE === "rollback-compatibility") {
            console.log(rows[0].encrypted ? "incompatible" : "compatible");
          } else if (rows[0].encrypted) {
            if (!process.env.MESSAGE_ENCRYPTION_KEY) {
              throw new Error("La version APP de repli est antérieure au chiffrement des messages.");
            }
            const { verifyMessageEncryptionKey } = await import("./dist/shared/message-encryption.js");
            await verifyMessageEncryptionKey(client);
          }
          break;
        } catch (error) {
          if (connected || attempt === 12) throw error;
          await sleep(2000);
        } finally {
          await client.end().catch(() => undefined);
        }
      }
    '
}

check_database_via_temporary_proxy() (
  # Ce proxy de test ne remplace pas le proxy de production.
  proxy="senzio-sql-check-$release-$BASHPID"
  trap 'docker rm -f "$proxy" >/dev/null 2>&1 || true' EXIT
  "${compose[@]}" run --rm -d --no-deps --pull never --name "$proxy" cloudsql-proxy >/dev/null
  check_database "$proxy" "$@"
)

verify_running_images() {
  local images service reference container expected actual
  images=$("${compose[@]}" config --format json |
    jq -er '.services | to_entries[] | "\(.key) \(.value.image)"')
  while read -r service reference; do
    container=$("${compose[@]}" ps -q "$service")
    expected=$(docker image inspect --format '{{.Id}}' "$reference")
    actual=$(docker inspect --format '{{.State.Running}} {{.Image}}' "$container")
    if [[ "$actual" != "true $expected" ]]; then
      echo "Image effective différente pour $stack/$service ($reference)." >&2
      return 1
    fi
    printf 'Image vérifiée sur %s/%s : %s\n' "$stack" "$service" "$reference"
  done <<< "$images"
}

verify_observability() {
  local marker="/assets/senzio-observability-$release.txt"
  local query="{service_name=\"frontend\"} | json | path=\"$marker\""
  local attempt
  local -a request=(curl --fail --silent --show-error --retry 8 --retry-all-errors --retry-delay 2
    --connect-timeout 2 --max-time 4)

  if ! "${request[@]}" http://127.0.0.1:3100/ready >/dev/null; then
    echo "Sonde Loki en échec." >&2
    return 1
  fi
  if ! "${request[@]}" http://127.0.0.1:16686/api/services | jq -e '.data | type == "array"' >/dev/null; then
    echo "Sonde Jaeger en échec." >&2
    return 1
  fi
  if ! "${request[@]}" http://127.0.0.1:3001/api/health | jq -e '.database == "ok"' >/dev/null; then
    echo "Sonde Grafana en échec." >&2
    return 1
  fi

  # Le 404 Nginx est attendu. Vérifier sa collecte valide le chemin Docker → Alloy → Loki.
  "${compose[@]}" exec -T frontend wget -q -O /dev/null "http://127.0.0.1$marker" || true
  for attempt in {1..20}; do
    if curl --fail --silent --show-error --connect-timeout 2 --max-time 4 --get \
      --data-urlencode "query=$query" --data-urlencode 'since=2m' \
      http://127.0.0.1:3100/loki/api/v1/query_range |
      jq -e '.status == "success" and any(.data.result[].values[]?; length > 0)' >/dev/null; then
      printf 'Collecte du journal de livraison %s vérifiée dans Loki.\n' "$release"
      return 0
    fi
    sleep 2
  done
  echo "Le journal de livraison est introuvable dans Loki." >&2
  return 1
}

configure_grafana() {
  local config has_grafana previous_container mounted_volume
  local ready="$root/grafana-data-ready"
  config=$("${compose[@]}" config --format json)
  has_grafana=$(jq -r '.services | has("grafana")' <<< "$config")
  if [[ "$has_grafana" != true ]]; then
    return 0
  fi

  if [[ "$action" == restore ]]; then
    # Sans copie validée, conserver la configuration exacte du conteneur historique.
    [[ -f "$ready" ]] || return 0
    # Les anciennes versions Compose ne déclaraient pas encore ce volume.
    cat > "$bundle/grafana-data.yml" <<'YAML'
services:
  grafana:
    volumes:
      - grafana_data:/var/lib/grafana
volumes:
  grafana_data: {}
YAML
    compose+=(-f "$bundle/grafana-data.yml")
    # Grafana conserve les règles enregistrées dans le volume si leur fichier disparaît.
    if ! jq -e 'any(.services.grafana.configs[]?; .target == "/etc/grafana/provisioning/alerting/senzio.yml")' <<< "$config" >/dev/null; then
      compose+=(-f "$bundle/grafana/rollback.compose.yml")
    fi
    return 0
  fi
  if [[ -f "$ready" ]]; then
    return 0
  fi

  grafana_uses_volume=$(jq -r 'any(.services.grafana.volumes[]?; .source == "grafana_data" and .target == "/var/lib/grafana")' <<< "$config")
  if [[ "$grafana_uses_volume" != true ]]; then
    return 0
  fi
  previous_container=$("${compose[@]}" ps --all -q grafana)
  if [[ -z "$previous_container" ]]; then
    return 0
  fi
  mounted_volume=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/grafana"}}{{.Name}}{{end}}{{end}}' "$previous_container")
  if [[ "$mounted_volume" != senzio-app_grafana_data ]]; then
    # Arrêter Grafana avant la copie pour conserver une base SQLite cohérente.
    docker stop "$previous_container" >/dev/null
    if ! docker cp -a "$previous_container:/var/lib/grafana/." - |
      "${compose[@]}" run --rm --no-deps -T --pull never --user 0:0 --entrypoint /bin/sh grafana \
        -ec 'tar -xpf - -C /var/lib/grafana'; then
      docker start "$previous_container" >/dev/null || true
      echo "Copie des données Grafana en échec avant la recréation du conteneur." >&2
      return 1
    fi
  fi
  touch "$ready"
}

# Utiliser les images de la tentative préparée pour sonder Cloud SQL sans réactiver le repli.
if [[ "$action" == rollback-compatibility ]]; then
  [[ "$stack" == app && "$previous" != none ]]
  select_release "$previous"
  if grep -q '^MESSAGE_ENCRYPTION_KEY_VERSION=' "$env_file"; then
    printf 'compatible\n'
  else
    select_release "$release"
    TURN_HMAC_SECRET= MESSAGE_ENCRYPTION_KEY= check_database_via_temporary_proxy rollback-compatibility
  fi
  exit
fi

select_release "$release"
grafana_uses_volume=false
# Les sondes réutilisent la configuration chargée dans le conteneur APP en cours.
if [[ "$action" != stop && "$action" != credentials && "$action" != storage ]]; then
  load_secrets
fi

case "$action" in
  stop)
    # Premier déploiement sans version de repli. Conserver les volumes de la stack.
    TURN_HMAC_SECRET= "${compose[@]}" stop
    ;;
  prepare)
    pull_images
    if [[ "$stack" == app ]]; then
      check_database_via_temporary_proxy
    fi
    ;;
  preflight)
    pull_images
    ;;
  activate|restore)
    if [[ "$stack" == app && "$action" == activate ]]; then
      "${compose[@]}" up -d --no-deps --pull never cloudsql-proxy
      check_database cloudsql-proxy
      "${compose[@]}" run --rm --no-deps -T --pull never backend node dist/db/migrate-cli.js
    elif [[ "$stack" == app && -z "$MESSAGE_ENCRYPTION_KEY" ]]; then
      "${compose[@]}" up -d --no-deps --pull never cloudsql-proxy
      check_database cloudsql-proxy
    fi
    if [[ "$stack" == app ]]; then
      configure_grafana
    fi
    up_args=(up -d --pull never --wait --wait-timeout 120)
    if [[ "$action" == restore ]]; then
      up_args+=(--remove-orphans)
    fi
    "${compose[@]}" "${up_args[@]}"
    verify_running_images
    if [[ "$grafana_uses_volume" == true ]]; then
      touch "$root/grafana-data-ready"
    fi
    if [[ "$stack" == app && "$action" == activate ]]; then
      verify_observability
    fi
    ;;
  credentials)
    [[ "$stack" == app ]]
    TURN_HMAC_SECRET= "${compose[@]}" exec -T backend node --input-type=module -e '
      import { createTurnCredentialsIssuer } from "./dist/modules/calls/index.js";
      const issue = createTurnCredentialsIssuer(process.env.TURN_HMAC_SECRET, process.env.TURN_DOMAIN);
      if (!issue) throw new Error("Configuration TURN absente du backend.");
      console.log(JSON.stringify(issue(`senzio-ci-${process.argv[1]}`)));
    ' "$release"
    ;;
  storage)
    [[ "$stack" == app ]]
    TURN_HMAC_SECRET= "${compose[@]}" exec -T backend node dist/modules/files/check-storage-cli.js
    ;;
  *)
    exit 2
    ;;
esac

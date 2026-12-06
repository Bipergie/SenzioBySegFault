#!/usr/bin/env bash
set -euo pipefail
umask 077

bundle=$1
stack=$2
action=$3
release=$4
previous=${5:-none}
[[ "$stack" == app || "$stack" == turn ]]
[[ "$release" =~ ^[0-9]+-[0-9]+$ ]]
[[ "$previous" == none || "$previous" =~ ^[0-9]+-[0-9]+$ ]]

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
        [[ "$last" == "$previous" && "$pending" == none ]]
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

load_secret() {
  local project version
  project=$(sed -n 's/^GCP_PROJECT=//p' "$env_file")
  version=$(sed -n 's/^TURN_SECRET_VERSION=//p' "$env_file")
  [[ "$project" =~ ^[a-z][a-z0-9-]+$ && "$version" =~ ^[1-9][0-9]*$ ]]

  token=$(curl --fail --silent --show-error --retry 3 -H 'Metadata-Flavor: Google' \
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token' |
    jq -er '.access_token')
  TURN_HMAC_SECRET=$(curl --fail --silent --show-error --retry 5 --retry-all-errors \
    -H "Authorization: Bearer $token" \
    "https://secretmanager.googleapis.com/v1/projects/$project/secrets/senzio-turn-hmac/versions/$version:access" |
    jq -er '.payload.data' | base64 --decode)
  [[ "$TURN_HMAC_SECRET" =~ ^[a-fA-F0-9]{64}$ ]] || {
    echo "Le secret TURN v$version doit contenir 64 caractères hexadécimaux." >&2
    return 1
  }
  export TURN_HMAC_SECRET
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
  "${compose[@]}" run --rm --no-deps -T --pull never -e "SQL_CHECK_HOST=$1" backend \
    node --input-type=module -e '
      import { accessSync } from "node:fs";
      import { setTimeout as sleep } from "node:timers/promises";
      import pg from "pg";

      accessSync("dist/db/migrate-cli.js");
      const url = new URL(process.env.DATABASE_URL);
      url.hostname = process.env.SQL_CHECK_HOST;
      for (let attempt = 1; ; attempt++) {
        const client = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 2500 });
        try {
          await client.connect();
          await client.query("SELECT 1");
          break;
        } catch (error) {
          if (attempt === 12) throw error;
          await sleep(2000);
        } finally {
          await client.end().catch(() => undefined);
        }
      }
    '
}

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

select_release "$release"
# Les sondes réutilisent la configuration chargée dans le conteneur APP en cours.
if [[ "$action" != stop && "$action" != credentials && "$action" != storage ]]; then
  load_secret
fi

case "$action" in
  stop)
    # Premier déploiement sans version de repli. Conserver les volumes de la stack.
    TURN_HMAC_SECRET= "${compose[@]}" stop
    ;;
  prepare)
    pull_images
    if [[ "$stack" == app ]]; then
      # Ce proxy de test a son propre nom et ne remplace pas le proxy de production.
      proxy="senzio-sql-check-$release"
      trap 'docker rm -f "$proxy" >/dev/null 2>&1 || true' EXIT
      "${compose[@]}" run --rm -d --no-deps --pull never --name "$proxy" cloudsql-proxy
      check_database "$proxy"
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
    fi
    up_args=(up -d --pull never --wait --wait-timeout 120)
    if [[ "$action" == restore ]]; then
      up_args+=(--remove-orphans)
    fi
    "${compose[@]}" "${up_args[@]}"
    verify_running_images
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

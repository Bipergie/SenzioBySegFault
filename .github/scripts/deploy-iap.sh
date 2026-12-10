#!/usr/bin/env bash
set -euo pipefail
umask 077

bundle=$(mktemp -d)
trap 'rm -rf -- "$bundle"' EXIT
release="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
[[ "$release" =~ ^[0-9]+-[0-9]+$ ]]
switching=false
committing=false

outputs=$(terraform -chdir=infra/terraform output -json)
zone=$(jq -er '.deployment.value.zone' <<< "$outputs")
domain=$(jq -er '.deployment.value.domain' <<< "$outputs")
cloudsql_instance=$(jq -er '.cloud_sql.value.connection_name' <<< "$outputs")
db_user=$(jq -er '.cloud_sql.value.iam_user | @uri' <<< "$outputs")
db_name=$(jq -er '.cloud_sql.value.database | @uri' <<< "$outputs")
files_bucket=$(jq -er '.files_bucket.value' <<< "$outputs")
app_private_ip=$(jq -er '.vm_addresses.value.app.private_ip' <<< "$outputs")
turn_public_ip=$(jq -er '.vm_addresses.value.turn.public_ip' <<< "$outputs")
turn_private_ip=$(jq -er '.vm_addresses.value.turn.private_ip' <<< "$outputs")
turn_domain="turn.$domain"

for stack in app turn; do
  mkdir "$bundle/$stack"
  cp "infra/compose/vm-$stack/docker-compose.yml" "$bundle/$stack/"
  cp .github/scripts/deploy-vm.sh "$bundle/$stack/"
  printf 'GCP_PROJECT=%s\nGCP_REGISTRY=%s\nTURN_SECRET_VERSION=%s\n' \
    "$GCP_PROJECT" "$GCP_REGISTRY" "$TURN_SECRET_VERSION" > "$bundle/$stack/compose.env"
done

cp -R infra/compose/vm-app/grafana "$bundle/app/"

printf '%s\n' "APP_DOMAIN=$domain" "ACME_EMAIL=$ACME_EMAIL" \
  "APP_PRIVATE_IP=$app_private_ip" "TURN_PRIVATE_IP=$turn_private_ip" \
  "FRONTEND_IMAGE=$FRONTEND_IMAGE" "BACKEND_IMAGE=$BACKEND_IMAGE" \
  "CLOUDSQL_INSTANCE=$cloudsql_instance" "DB_USER=$db_user" "DB_NAME=$db_name" "GCS_FILES_BUCKET=$files_bucket" \
  "AZURE_TENANT_ID=$ENTRA_TENANT_ID" "AZURE_API_CLIENT_ID=$ENTRA_API_CLIENT_ID" \
  "MESSAGE_ENCRYPTION_KEY_VERSION=$MESSAGE_ENCRYPTION_KEY_VERSION" \
  "TURN_DOMAIN=$turn_domain" >> "$bundle/app/compose.env"
printf '%s\n' "TURN_DOMAIN=$turn_domain" "TURN_PUBLIC_IP=$turn_public_ip" \
  "TURN_PRIVATE_IP=$turn_private_ip" >> "$bundle/turn/compose.env"

ssh-keygen -q -t ed25519 -N '' -f "$bundle/iap-key"
ssh_vm() {
  local stack=$1
  shift
  gcloud compute ssh "senzio-$stack" --quiet --project="$GCP_PROJECT" --zone="$zone" \
    --tunnel-through-iap --ssh-key-file="$bundle/iap-key" --ssh-key-expire-after=30m \
    --strict-host-key-checking=yes --ssh-flag=-T --ssh-flag=-oBatchMode=yes "$@"
}

run_vm() {
  local stack=$1 operation=$2 version=$3 fallback=${4:-none} expected_pending=${5:-none}
  local files=(docker-compose.yml compose.env deploy-vm.sh)
  if [[ "$stack" == app ]]; then
    files+=(grafana)
  fi
  local remote='set -euo pipefail
    umask 077
    bundle=$(mktemp -d)
    trap "rm -rf -- \"$bundle\"" EXIT
    tar -xf - -C "$bundle"
    bash "$bundle/deploy-vm.sh" "$bundle" "$@"'
  tar -cf - -C "$bundle/$stack" "${files[@]}" |
    ssh_vm "$stack" --command "sudo -n bash -c '$remote' _ $stack $operation $version $fallback $expected_pending"
}

read_deployment_state() {
  local output extra
  output=$(run_vm app state "$release") || return 1
  read -r last pending extra <<< "$output"
  [[ -z "$extra" ]] &&
    [[ "$last" == none || "$last" =~ ^[0-9]+-[0-9]+$ ]] &&
    [[ "$pending" == none || "$pending" =~ ^[0-9]+-[0-9]+$ ]]
}

recover() {
  local stable=$1 failed=$2 stage=restore target=$1 result=0 stack compatibility
  if [[ "$stable" == none ]]; then
    stage=stop
    target=$failed
  else
    # Contrôler le schéma avant de restaurer l'une des deux stacks.
    if ! compatibility=$(run_vm app rollback-compatibility "$failed" "$stable"); then
      echo "::error::Vérification de la compatibilité APP de repli en échec." >&2
      return 1
    fi
    case "$compatibility" in
      incompatible)
        echo "::warning::La version APP de repli est antérieure au chiffrement des messages. Une version compatible doit être déployée sur APP et TURN." >&2
        return 2
        ;;
      compatible) ;;
      *)
        echo "::error::Résultat inattendu du contrôle de compatibilité APP." >&2
        return 1
        ;;
    esac
  fi

  for stack in turn app; do
    if ! run_vm "$stack" "$stage" "$target"; then
      echo "::error::Reprise impossible sur ${stack^^} pour la version $failed." >&2
      result=1
    fi
  done
  if (( result != 0 )) || ! run_vm app clear "$failed" "$stable"; then
    echo "::error::Reprise incomplète. Le journal de bascule sera repris au prochain lancement." >&2
    return 1
  fi
  printf 'Reprise APP et TURN terminée (dernière version validée %s).\n' "$stable"
}

on_exit() {
  local status=$?
  trap - EXIT INT TERM
  if (( status != 0 )) && [[ "$switching" == true ]]; then
    if [[ "$committing" == false ]]; then
      recover "$last" "$release" || true
    elif ! read_deployment_state; then
      echo "::error::Confirmation de la bascule inconnue. Le prochain lancement relira le journal." >&2
    elif [[ "$pending" == "$release" ]]; then
      recover "$last" "$release" || true
    fi
  fi
  rm -rf -- "$bundle"
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for stack in turn app; do
  for attempt in {1..12}; do
    if ssh_vm "$stack" --command true < /dev/null; then
      break
    fi
    if (( attempt == 12 )); then
      echo "::error::SSH IAP indisponible sur ${stack^^}." >&2
      exit 1
    fi
    sleep 10
  done
done

read_deployment_state
if [[ "$pending" != none ]]; then
  if recover "$last" "$pending"; then
    pending=none
  else
    recovery_status=$?
    if (( recovery_status != 2 )); then exit "$recovery_status"; fi
    printf 'Préparation de la version %s pour reprendre la bascule %s.\n' "$release" "$pending"
  fi
fi

for stack in turn app; do
  if [[ "$last" != none && "$pending" == none ]]; then
    if ! run_vm "$stack" preflight "$last"; then
      echo "::error::Version de repli indisponible sur ${stack^^}." >&2
      exit 1
    fi
  fi
  if ! run_vm "$stack" prepare "$release" "$last"; then
    echo "::error::Préparation de ${stack^^} en échec avant la bascule." >&2
    exit 1
  fi
done

run_vm app begin "$release" "$last" "$pending"
switching=true
for stack in turn app; do
  if ! run_vm "$stack" activate "$release"; then
    echo "::error::Bascule de ${stack^^} en échec." >&2
    exit 1
  fi
done

request=(curl --fail --silent --show-error --retry 8 --retry-all-errors --retry-delay 5
  --connect-timeout 5 --max-time 10)
failed=0
if ! http_status=$("${request[@]}" "https://$domain/" -o "$bundle/index.html" --write-out '%{http_code}') ||
  [[ "$http_status" != 200 ]] ||
  ! grep -Fq 'id="app"' "$bundle/index.html"; then
  echo "::error::Frontend inaccessible ou page Senzio absente sur https://$domain/." >&2
  failed=1
fi
if ! "${request[@]}" "https://$domain/health" | jq -e '.status == "ok"' >/dev/null; then
  echo "::error::Sonde HTTPS du backend en échec sur https://$domain/health." >&2
  failed=1
fi
if ! run_vm app credentials "$release" |
  python .github/scripts/probe-turn.py "$turn_domain" "$turn_public_ip"; then
  echo "::error::Sonde STUN/TURN en échec depuis le runner sur $turn_domain:3478." >&2
  failed=1
fi
if ! run_vm app storage "$release"; then
  echo "::error::Sonde Cloud Storage en échec depuis le backend APP." >&2
  failed=1
fi
if (( failed != 0 )); then
  exit 1
fi

committing=true
run_vm app commit "$release"
switching=false

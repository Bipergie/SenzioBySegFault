#!/usr/bin/env bash
set -euo pipefail

target=${1:?Indiquer la cible du scan}
reports=${2:?Indiquer le dossier de rapports}
mkdir -p -- "$reports"

compose=(docker compose --project-name senzio-ci-scan --profile '*')
case "$target" in
  frontend|backend|compose-local)
    compose+=(-f docker-compose.yml)
    ;;
  compose-vm-app|compose-vm-turn)
    stack="infra/compose/${target#compose-}"
    compose+=(-f "$stack/docker-compose.yml" --env-file "$stack/.env.example")
    ;;
  *)
    printf 'Cible Trivy inconnue : %s\n' "$target" >&2
    exit 2
    ;;
esac

config=$("${compose[@]}" config --format json)
case "$target" in
  frontend|backend)
    services=$(jq -er --arg target "$target" '.services | keys[] | select(. == $target)' <<< "$config")
    ;;
  *)
    # Les images de Senzio sont construites dans leurs jobs dédiés.
    services=$(jq -er '.services | del(.frontend, .backend) | keys[]' <<< "$config")
    ;;
esac

failed=0
while IFS= read -r service; do
  image=$(jq -er --arg service "$service" '.services[$service].image // (.name + "-" + $service)' <<< "$config")
  source=remote
  if jq -e --arg service "$service" '.services[$service].build != null' <<< "$config" > /dev/null; then
    if ! "${compose[@]}" build --pull "$service"; then
      printf 'Échec de construction de %s.\n' "$service" >&2
      failed=1
      continue
    fi
    source=docker
  fi

  printf '\nScan de %s (%s)\n' "$image" "$service"
  report="$reports/$service.json"
  if ! trivy image --image-src "$source" --scanners vuln --severity HIGH,CRITICAL \
    --format json --output "$report" "$image"; then
    printf 'Échec du scan de %s.\n' "$image" >&2
    failed=1
    continue
  fi
  trivy convert --format table "$report"
  critical=$(jq -e '[.Results[]?.Vulnerabilities[]? | select(.Severity == "CRITICAL")] | length' "$report")
  if (( critical > 0 )); then
    printf '%s : %s vulnérabilité(s) CRITICAL.\n' "$image" "$critical" >&2
    failed=1
  fi
done <<< "$services"

exit "$failed"

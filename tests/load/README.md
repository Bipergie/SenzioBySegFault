# Exécuter TEST-03

Depuis la racine du dépôt, utiliser k6 2.4.0 et Python 3.11 ou supérieur. Les tests s’exécutent à la demande sur l’environnement désigné, depuis un générateur dont on connaît l’adresse IP publique et le trajet réseau. Les scénarios exportent des agrégats JSON. Conserver les fichiers d’identifiants dans un répertoire privé hors du dépôt. [Rapport et résultats](../../docs/test-03-rapport.md)

```bash
umask 077
export TEST03_DIR="$(mktemp -d)"
python3 -m venv "$TEST03_DIR/venv"
"$TEST03_DIR/venv/bin/pip" install -r tests/load/requirements.txt
```

## VM APP

Préparer des jetons d’accès Entra délégués avec le scope `access_as_user`. Chaque compte doit être membre du salon de test associé. Le fichier privé est un tableau d’objets au format suivant.

```json
[
  { "token": "<jeton d’accès>", "conversationId": "<UUID du salon de test>" }
]
```

Définir `APP_BASE_URL` sur l’origine HTTPS de la VM APP et `FIXTURES_FILE` sur ce fichier privé. Le profil suivant monte jusqu’à 60 connexions Socket.IO et franchit la limite REST de l’application depuis une seule IP.

```bash
REST_RPS=1,1,2,4 WS_VUS=5,15,30,60 RAMP_SECONDS=10 HOLD_SECONDS=45 \
  SUMMARY_FILE="$TEST03_DIR/app-auth.json" k6 run tests/load/app.js
```

Sans jeton, le profil public mesure `GET /health`, l’upgrade WebSocket et l’ouverture Engine.IO. Il envoie les pongs Engine.IO pendant la durée de la connexion.

```bash
APP_PUBLIC=1 REST_RPS=1,5,10,20 WS_VUS=5,15,30,60 HOLD_SECONDS=40 \
  SUMMARY_FILE="$TEST03_DIR/app-public.json" k6 run tests/load/app.js
```

`REST_RPS` et `WS_VUS` contiennent le même nombre de paliers, au plus six. Mettre la série à zéro pour désactiver son scénario. Une rampe dure 10 s et un palier dure 45 s par défaut. Chaque session WebSocket dure 35 s et l’intervalle entre deux événements `typing` est de 5 s. Ces durées sont réglables avec `RAMP_SECONDS`, `HOLD_SECONDS`, `WS_SESSION_SECONDS` et `WS_EVENT_INTERVAL_MS`. Prévoir un palier plus long qu’une session pour obtenir des mesures de connexion à chaque niveau.

Le seuil de latence des lectures REST et des accusés de réception est de 300 ms au P95 et 800 ms au P99. Le seuil de connexion est de 500 ms au P95 et 1 000 ms au P99. Le taux d’erreur visé est inférieur à 1 %. k6 renvoie 99 si un seuil échoue. Pour le profil qui franchit le quota REST, relever séparément les HTTP 429 et les autres erreurs.

## VM TURN

Le script utilise les identifiants temporaires du véritable endpoint `GET /api/v1/calls/turn-credentials`. Pour demander 105 allocations sans atteindre le quota individuel de 8, préparer au moins 14 identités distinctes. Un administrateur peut aussi fournir un fichier privé contenant un tableau de réponses au format de cet endpoint, au moyen de l’émetteur TURN de Senzio. Exécuter le test de capacité lorsque les allocations existantes sont à zéro et rester sur la cible autorisée.

```bash
"$TEST03_DIR/venv/bin/python" tests/load/turn.py \
  --fixtures-file "$FIXTURES_FILE" --app-url "$APP_BASE_URL" \
  --summary-file "$TEST03_DIR/turn.json"
```

Avec des identifiants TURN déjà obtenus, remplacer `--fixtures-file … --app-url …` par `--credentials-file …`. Le profil par défaut demande 2, 10, 25, 50, 75, 100 puis 105 allocations, à raison de cinq nouvelles demandes par seconde. Il maintient les allocations pendant les paliers successifs et échange des datagrammes UDP de 160 octets à 50 requêtes d’écho par seconde et par allocation appariée. Le RTT inclut les trajets aller et retour via les deux allocations. Les seuils média choisis pour l’essai sont un P99 inférieur à 500 ms et moins de 1 % de réponses perdues. Un dépassement arrête la montée après le palier en cours. `--allocation-only` mesure la capacité d’admission et la reprise après libération des allocations.

Le plafond attendu est de 100 allocations. Le scénario valide les ports `49160–49259`, les refus TURN attendus `486` ou `508` au-delà du plafond et la réallocation finale. Avec un unique compte TURN, la commande suivante vérifie le quota individuel.

```bash
"$TEST03_DIR/venv/bin/python" tests/load/turn.py \
  --credentials-file "$TEST03_DIR/turn-un-compte.json" \
  --stages 1,8,9 --per-user 9 --expect-capacity 8 --hold 5 \
  --summary-file "$TEST03_DIR/turn-quota-utilisateur.json"
```

Dans Grafana, relever les allocations coturn, le CPU et la mémoire des deux VM ainsi que les connexions Socket.IO actives et les erreurs HTTP. Noter les heures de début et de fin de chaque exécution. [Configuration VM TURN](../../infra/compose/vm-turn/docker-compose.yml) · [Tableaux Grafana](../../infra/compose/vm-app/grafana/dashboards)

## Banc local

Le banc utilise un hôte Linux avec Docker et Node.js 26. Il démarre un PostgreSQL jetable et prépare 16 comptes signés par la fixture Entra locale, ainsi qu’un salon de 100 messages synthétiques. Le backend écoute sur loopback et supprime le schéma temporaire à l’arrêt. Pour mesurer la capacité du backend par une seule IP en local, le scénario peut porter le plafond REST à 10 000 requêtes/minute grâce à `LOCAL_REST_MAX`.

```bash
docker run --detach --rm --name senzio-test03-postgres \
  -e POSTGRES_USER=senzio -e POSTGRES_PASSWORD=senzio -e POSTGRES_DB=senzio_load \
  -p 127.0.0.1:55434:5432 postgres:17.12-alpine3.24
npm --prefix apps/backend ci
docker exec senzio-test03-postgres pg_isready -h 127.0.0.1 -U senzio -d senzio_load

export TEST_DATABASE_URL=postgres://senzio:senzio@127.0.0.1:55434/senzio_load
export APP_BASE_URL=http://127.0.0.1:33034
export FIXTURES_FILE="$TEST03_DIR/comptes-local.json"
LOCAL_REST_MAX=10000 NODE_ENV=production \
  apps/backend/node_modules/.bin/tsx apps/backend/test/helpers/load-app.ts &
test03_app_pid=$!
```

Une fois le fichier de comptes créé, lancer le profil local `1,5,10,20` requêtes/s et `10,25,50,100` connexions WebSocket.

```bash
SUMMARY_FILE="$TEST03_DIR/app-local.json" k6 run tests/load/app.js
kill -TERM "$test03_app_pid"
wait "$test03_app_pid"
docker stop senzio-test03-postgres
```

Pour ajouter TURN au banc, exécuter les commandes suivantes **avant** de lancer le backend. Docker doit rendre l’IPv4 du conteneur joignable depuis l’hôte Linux. Le digest est celui de la VM TURN.

```bash
export TURN_DOMAIN=198.18.34.10
export TURN_HMAC_SECRET="$(openssl rand -hex 32)"
docker network create --subnet=198.18.34.0/24 senzio-test03-turn
docker run --detach --rm --name senzio-test03-coturn \
  --network senzio-test03-turn --ip "$TURN_DOMAIN" \
  coturn/coturn@sha256:974824bdefa8759b7aa4508daf5066fdd9f5411e925055b6132fb2904aecca01 \
  --realm=test03.local --use-auth-secret --static-auth-secret="$TURN_HMAC_SECRET" \
  --listening-ip="$TURN_DOMAIN" --relay-ip="$TURN_DOMAIN" \
  --min-port=49160 --max-port=49259 --no-tcp-relay --user-quota=8 --total-quota=100 --no-tls --no-cli
```

Lancer la commande TURN de la section précédente avec l’origine locale et le fichier de comptes du banc. Une fois les mesures enregistrées, arrêter `senzio-test03-coturn`, retirer le réseau Docker de test et effacer le fichier privé temporaire. [Configuration coturn](../../infra/compose/vm-turn/docker-compose.yml)

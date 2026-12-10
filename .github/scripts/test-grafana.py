#!/usr/bin/env python3
"""Vérifie les tableaux, les requêtes Explore, les droits et une alerte dans une stack isolée."""

import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "infra/compose/vm-app"
GRAFANA_AUTH = {"Authorization": "Basic " + base64.b64encode(b"admin:grafana-test-admin").decode()}
TARGET_ALERT = "Senzio · Cible indisponible"
SENZIO_RULES = {"senzio-target-down", "senzio-http-errors", "senzio-vm-cpu", "senzio-vm-memory"}
LOCAL_DATASOURCE = "prom-manuel"
GRAFANA_PATH = "/admin/supervision"
SESSION_PATH = "/api/v1/admin/supervision/session"
TEST_HOST = "supervision.test"
LOG_MESSAGE = "OBS-03 Grafana Explore"
LOKI_QUERY = {
    "datasource": {"uid": "senzio-loki", "type": "loki"}, "queryType": "range",
    "expr": '{service_name="backend",environment="test"}',
}
BACKEND_PROBE = """
import { randomBytes } from 'node:crypto';
import { trace } from '@opentelemetry/api';
import { buildApp } from './dist/app.js';
import { migrate } from './dist/db/migrate.js';
import { AuthError, createAuthenticate } from './dist/entrypoints/index.js';
import { getPool } from './dist/shared/index.js';
import { startTracing, traceDatabase } from './dist/tracing.js';

process.env.MESSAGE_ENCRYPTION_KEY = randomBytes(32).toString('hex');
const pool = getPool();
const client = await pool.connect();
let users;
try {
  await migrate(client);
  ({ rows: users } = await client.query(`
    INSERT INTO utilisateurs (entra_tenant_id, entra_object_id, prenom, nom, role_plateforme)
    VALUES (gen_random_uuid(), gen_random_uuid(), 'Ada', 'Test', 'administrateur'),
           (gen_random_uuid(), gen_random_uuid(), 'Alan', 'Test', 'membre')
    RETURNING id, entra_tenant_id, entra_object_id, role_plateforme
  `));
  const [first, second] = users.map(user => user.id).sort();
  const { rows: rooms } = await client.query(`
    INSERT INTO conversations (type, creee_par_id, participant_1_id, participant_2_id)
    VALUES ('privee', $1, $1, $2) RETURNING id
  `, [first, second]);
  const { rows: calls } = await client.query(`
    INSERT INTO appels (conversation_id, initiateur_id, type_media)
    VALUES ($1, $2, 'audio') RETURNING id
  `, [rooms[0].id, first]);
  await client.query(`
    INSERT INTO metriques_qos_appel
      (appel_id, utilisateur_id, mesuree_le, via_relais_turn, rtt_ms, gigue_ms, perte_paquets_pct, debit_kbps)
    VALUES ($1, $2, now(), false, 40, 4, 1, 150),
           ($1, $2, now(), false, 60, 6, 3, 250),
           ($1, $2, now(), true, 100, 10, 5, 400),
           ($1, $2, now() - interval '1 hour', false, 999, 999, 80, 999)
  `, [calls[0].id, first]);
} finally {
  client.release();
}

const tracing = startTracing();
const db = traceDatabase(pool);
const authenticate = createAuthenticate({ db, verifyToken: async (token) => {
  const user = users.find(({ role_plateforme }) => role_plateforme === token);
  if (!user) throw new AuthError(401, 'invalid_token', 'Jeton de test inconnu.');
  return { tenantId: user.entra_tenant_id, objectId: user.entra_object_id };
} });
const app = buildApp({
  db, authenticate, supervisionEnabled: process.env.GRAFANA_SUPERVISION_ENABLED === 'true',
  traceRequests: true, metrics: { host: '0.0.0.0', port: 9464 },
});
app.get('/grafana-probe', async () => {
  await db.query('SELECT 1');
  return { trace_id: trace.getActiveSpan().spanContext().traceId };
});
app.addHook('onClose', () => tracing.shutdown());
await app.listen({ host: '0.0.0.0', port: 3000 });
process.once('SIGTERM', () => app.close());
"""


def docker(*args, **options):
    return subprocess.run(("docker", *args), cwd=ROOT, timeout=300, check=True, text=True, **options)


def request(url, payload=None, headers=None, method=None):
    data = None if payload is None else json.dumps(payload).encode()
    request_headers = dict(headers or {})
    if data is not None:
        request_headers["Content-Type"] = "application/json"
    with urlopen(Request(url, data=data, headers=request_headers, method=method), timeout=5) as response:
        return response.read()


def fetch(url, **options):
    return json.loads(request(url, **options))


def wait_for(description, check):
    deadline = time.monotonic() + 85
    while time.monotonic() < deadline:
        try:
            result = check()
            if result:
                return result
        except (URLError, ConnectionError, TimeoutError) as error:
            if isinstance(error, HTTPError) and error.code < 500:
                raise
        time.sleep(1)
    raise AssertionError(f"Délai dépassé : {description}")


def service_url(lab, service, port):
    return "http://" + docker(*lab, "port", service, port, capture_output=True).stdout.strip()


def setup_lab(config, project):
    source = config["services"]
    services = {name: source[name] for name in ("grafana", "prometheus", "loki", "jaeger")}
    for service, port in (("grafana", 3000), ("loki", 3100), ("jaeger", 16686)):
        services[service]["ports"] = [f"127.0.0.1::{port}"]
    services["loki"]["volumes"] = ["loki_data:/loki"]
    services["jaeger"]["volumes"] = ["jaeger_data:/tmp"]
    grafana = services["grafana"]
    grafana["environment"]["GF_SECURITY_ADMIN_PASSWORD"] = "grafana-test-admin"
    grafana["labels"]["traefik.docker.network"] = f"{project}_supervision"
    grafana["labels"]["traefik.http.routers.grafana.entrypoints"] = "web"
    grafana["labels"].pop("traefik.http.routers.grafana.tls.certresolver")
    traefik = services["traefik"] = source["traefik"]
    traefik["command"] = [
        "--providers.docker=true", "--providers.docker.exposedbydefault=false",
        f"--providers.docker.network={project}_private", "--entrypoints.web.address=:80",
    ]
    traefik["ports"] = ["127.0.0.1::80"]
    traefik["volumes"] = [mount for mount in traefik["volumes"] if mount["type"] == "bind"]
    traefik["networks"]["private"] = traefik["networks"].pop("edge")
    services["prometheus"].pop("ports", None)
    services["postgres"] = {
        "image": "postgres:17-alpine",
        "environment": {"POSTGRES_PASSWORD": "grafana-test-postgres"},
        "healthcheck": {"test": ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "postgres"], "interval": "1s", "retries": 30},
        "networks": ["private"],
    }
    trace_env = {key: value for key, value in source["backend"]["environment"].items() if key.startswith("OTEL_")}
    services["backend"] = {
        "build": {"context": str(ROOT / "apps/backend")},
        "command": ["node", "--input-type=module", "-e", BACKEND_PROBE],
        "environment": dict(trace_env, DATABASE_URL="postgres://postgres:grafana-test-postgres@postgres:5432/postgres",
                            GRAFANA_SUPERVISION_ENABLED=source["backend"]["environment"]["GRAFANA_SUPERVISION_ENABLED"]),
        "depends_on": {"postgres": {"condition": "service_healthy"}},
        "ports": ["127.0.0.1::3000"],
        "networks": ["private"],
        "labels": source["backend"]["labels"],
    }
    services["backend"]["labels"]["traefik.http.routers.backend.entrypoints"] = "web"
    services["backend"]["labels"].pop("traefik.http.routers.backend.tls.certresolver")
    for vm in ("app", "turn"):
        services[f"node-{vm}"] = {
            "image": source["node-exporter"]["image"],
            "command": ["--collector.disable-defaults", "--collector.cpu", "--collector.meminfo"],
            "networks": ["private"],
        }
    # Les métriques coturn de test sont déterministes. OBS-01 teste déjà l'exporteur coturn réel.
    coturn_metrics = "# TYPE turn_packet_processed counter\nturn_packet_processed 120\nturn_total_allocations 2\n"
    services["coturn"] = {
        "image": "node:26-alpine",
        "command": ["node", "-e", 'require("node:http").createServer((_, r) => {'
                    ' r.setHeader("Content-Type","text/plain; version=0.0.4");'
                    f"r.end({json.dumps(coturn_metrics)}); }}).listen(9641);"],
        "networks": ["private"],
    }
    names = {mount["source"] for service in services.values() for mount in service.get("configs", [])}
    configs = {name: config["configs"][name] for name in names}
    testing_prometheus = configs["prometheus"]["content"].replace("node-turn:9641", "coturn:9641")
    configs["prometheus"]["content"] = testing_prometheus.replace("scrape_interval: 15s", "scrape_interval: 2s").replace(
        "scrape_timeout: 5s", "scrape_timeout: 1s",
    )
    # Même règle et même seuil, avec un délai court dans la stack de test.
    alerting = Path(configs["grafana-alerts"]["file"]).read_text(encoding="utf-8")
    configs["grafana-alerts"] = {"content": alerting.replace("interval: 1m", "interval: 10s")
                                 .replace("for: 1m", "for: 0s").replace("$", "$$")}
    return {
        "services": services,
        "networks": {"private": {}, "supervision": config["networks"]["supervision"]},
        "configs": configs,
        "volumes": {name: {} for name in ("grafana_data", "prometheus_data", "loki_data", "jaeger_data")},
    }


def seed_local_datasource(fallback):
    docker(*fallback, "up", "-d", "--wait", "grafana")
    instance = service_url(fallback, "grafana", "3000")
    wait_for("Grafana historique prêt", lambda: fetch(instance + "/api/health")["database"] == "ok")
    fetch(instance + "/api/datasources", headers=GRAFANA_AUTH, payload={
        "name": "Prometheus", "uid": LOCAL_DATASOURCE, "type": "prometheus",
        "access": "proxy", "url": "http://prometheus:9090", "isDefault": True,
    })


def explore(instance, headers, target):
    now = int(time.time() * 1_000)
    payload = {"from": str(now - 300_000), "to": str(now), "queries": [{"refId": "A", **target}]}
    return json.dumps(fetch(instance + "/api/ds/query", payload=payload, headers=headers)["results"]["A"]["frames"])


def verify_grafana(lab):
    grafana = service_url(lab, "grafana", "3000") + GRAFANA_PATH
    backend = service_url(lab, "backend", "3000")
    loki = service_url(lab, "loki", "3100")
    jaeger = service_url(lab, "jaeger", "16686")
    wait_for("Grafana prêt", lambda: fetch(grafana + "/api/health")["database"] == "ok")
    wait_for("backend prêt", lambda: fetch(backend + "/health")["status"] == "ok")
    wait_for("Loki prêt", lambda: request(loki + "/ready").strip() == b"ready")
    wait_for("Jaeger prêt", lambda: "data" in fetch(jaeger + "/api/services"))
    trace_id = fetch(backend + "/grafana-probe", headers={"Authorization": "Bearer membre"})["trace_id"]
    request(loki + "/loki/api/v1/push", {"streams": [{
        "stream": {"job": "docker", "service_name": "backend", "environment": "test"},
        "values": [[str(time.time_ns()), LOG_MESSAGE]],
    }]})

    def grafana_api(path, payload=None):
        return fetch(grafana + path, payload=payload, headers=GRAFANA_AUTH)

    def promql(expr):
        query = urlencode({"query": expr.replace("$__rate_interval", "1m")})
        return grafana_api(f"/api/datasources/proxy/uid/senzio-prometheus/api/v1/query?{query}")["data"]["result"]

    assert {ds["uid"] for ds in grafana_api("/api/datasources")} == {
        LOCAL_DATASOURCE, "senzio-prometheus", "senzio-loki", "senzio-jaeger",
    }
    manual = grafana_api(f"/api/datasources/uid/{LOCAL_DATASOURCE}")
    assert manual["name"] == "Prometheus" and manual["isDefault"] and not manual["readOnly"]
    rules = grafana_api("/api/v1/provisioning/alert-rules")
    assert {rule["uid"] for rule in rules} == SENZIO_RULES
    for uid in ("senzio-infrastructure", "senzio-api-realtime", "senzio-appels"):
        dashboard = grafana_api(f"/api/dashboards/uid/{uid}")["dashboard"]
        for panel in dashboard["panels"]:
            for target in panel["targets"]:
                wait_for(panel["title"], lambda: promql(target["expr"]))
    rtt = promql('senzio_qos_rtt_ms{job="backend"}')
    assert {row["metric"]["path"]: float(row["value"][1]) for row in rtt} == {"direct": 50, "turn": 100}

    wait_for("log retrouvé dans Explore", lambda: LOG_MESSAGE in explore(grafana, GRAFANA_AUTH, LOKI_QUERY))
    wait_for("trace retrouvée dans Explore", lambda: trace_id in explore(grafana, GRAFANA_AUTH, {
        "datasource": {"uid": "senzio-jaeger", "type": "jaeger"}, "queryType": "search",
        "service": "senzio-backend", "operation": "GET /grafana-probe", "limit": 10,
    }))

    def target_rule():
        response = grafana_api("/api/prometheus/grafana/api/v1/rules")
        return next((rule for group in response["data"]["groups"] for rule in group["rules"]
                     if rule["name"] == TARGET_ALERT), {})

    def inactive():
        rule = target_rule()
        return rule.get("health") == "ok" and rule.get("state") == "inactive"

    wait_for("règle de disponibilité au repos", inactive)
    docker(*lab, "stop", "node-turn")
    wait_for("alerte de la VM TURN déclenchée", lambda: any(
        alert["labels"].get("vm") == "turn" and alert["labels"].get("job") == "node"
        and alert["state"] == "Alerting" and "node sur turn" in alert["annotations"]["summary"]
        for alert in target_rule().get("alerts", [])
    ))


def expect_http_error(status, url, **options):
    try:
        request(url, **options)
    except HTTPError as error:
        assert error.code == status, (url, error.code, error.read())
    else:
        raise AssertionError(f"{url} devait répondre {status}")


def verify_supervision(lab):
    gateway = service_url(lab, "traefik", "80")
    route = gateway + GRAFANA_PATH
    host = {"Host": TEST_HOST}
    expect_http_error(401, route + "/", headers=host)
    expect_http_error(401, route + "/api/user", headers={**host, "X-WEBAUTH-USER": "admin"})
    expect_http_error(401, gateway + SESSION_PATH, method="POST", headers=host)
    member = {**host, "Authorization": "Bearer membre"}
    expect_http_error(403, gateway + SESSION_PATH, method="POST", headers=member)
    assert "supervision_enabled" not in fetch(gateway + "/api/v1/me", headers=member)

    admin = {**host, "Authorization": "Bearer administrateur"}
    assert fetch(gateway + "/api/v1/me", headers=admin)["supervision_enabled"] is True

    def open_session():
        with urlopen(Request(gateway + SESSION_PATH, headers=admin, method="POST"), timeout=5) as response:
            assert json.load(response)["url"] == GRAFANA_PATH + "/"
            cookie = response.headers["Set-Cookie"]
        assert all(flag in cookie for flag in ("Secure", "HttpOnly", "SameSite=Strict"))
        return {**host, "Cookie": cookie.split(";", 1)[0]}

    session = open_session()
    user = fetch(route + "/api/user", headers={**session, "X-WEBAUTH-USER": "admin", **GRAFANA_AUTH})
    assert user["login"].startswith("senzio-") and not user["isGrafanaAdmin"], user
    assert fetch(route + "/api/user/orgs", headers=session)[0]["role"] == "Viewer"
    assert b"<title>Grafana</title>" in request(route + "/explore", headers=session)
    assert {"senzio-loki", "senzio-prometheus", "senzio-jaeger"} <= {
        source["uid"] for source in fetch(route + "/api/datasources", headers=session)
    }
    assert LOG_MESSAGE in explore(route, session, LOKI_QUERY)
    expect_http_error(403, route + "/api/dashboards/db", headers=session, payload={
        "dashboard": {"title": "Lecture seule", "panels": []},
    })

    request(gateway + SESSION_PATH, method="DELETE", headers={**session, **admin})
    expect_http_error(401, route + "/api/user", headers=session)

    session = open_session()
    docker(*lab, "exec", "-T", "postgres", "psql", "-U", "postgres", "-c",
           "UPDATE utilisateurs SET etat_compte = 'suspendu' WHERE role_plateforme = 'administrateur'")
    expect_http_error(403, route + "/api/user", headers=session)


def verify_rollback(fallback, lab):
    def api(instance, route, payload=None):
        return fetch(instance + route, payload=payload, headers=GRAFANA_AUTH)

    instance = service_url(lab, "grafana", "3000") + GRAFANA_PATH
    folder = api(instance, "/api/folders", {"uid": "ops-local", "title": "Exploitation locale"})
    api(instance, "/api/dashboards/db", {
        "dashboard": {"uid": "ops-local-dashboard", "title": "Tableau local", "panels": []},
        "folderUid": folder["uid"],
    })
    rules_route = "/api/v1/provisioning/alert-rules"
    template = next(rule for rule in api(instance, rules_route) if rule["uid"] == "senzio-target-down")
    template["data"][0]["datasourceUid"] = LOCAL_DATASOURCE
    template["data"][0]["model"]["datasource"]["uid"] = LOCAL_DATASOURCE
    api(instance, rules_route, {
        **{key: template[key] for key in ("condition", "data", "for", "noDataState", "execErrState")},
        "uid": "ops-local-rule", "title": "Règle locale", "folderUID": folder["uid"],
        "ruleGroup": "Exploitation locale", "isPaused": True,
    })

    for recreate in ((), ("--force-recreate",)):
        docker(*fallback, "up", "-d", "--no-deps", "--wait", *recreate, "grafana")
        instance = service_url(fallback, "grafana", "3000")
        assert {rule["uid"] for rule in api(instance, rules_route)} == {"ops-local-rule"}
        assert api(instance, "/api/dashboards/uid/ops-local-dashboard")["dashboard"]["title"] == "Tableau local"
        assert {source["uid"] for source in api(instance, "/api/datasources")} == {LOCAL_DATASOURCE}

    docker(*lab, "up", "-d", "--no-deps", "grafana")
    instance = service_url(lab, "grafana", "3000") + GRAFANA_PATH
    wait_for("règles réinstallées par OBS-03", lambda: {
        rule["uid"] for rule in api(instance, rules_route)
    } == SENZIO_RULES | {"ops-local-rule"})


def test():
    project = f"senzio-grafana-test-{uuid4().hex[:8]}"
    compose = ("compose", "-p", project)
    rendered = docker(*compose, "--env-file", str(APP / ".env.example"), "-f", str(APP / "docker-compose.yml"),
                      "config", "--format", "json", capture_output=True,
                      env=dict(os.environ, OTEL_TRACES_SAMPLER_ARG="1", APP_PRIVATE_IP="node-app", TURN_PRIVATE_IP="node-turn",
                               APP_DOMAIN=TEST_HOST))
    with tempfile.TemporaryDirectory(prefix=project) as directory:
        path = Path(directory) / "compose.json"
        path.write_text(json.dumps(setup_lab(json.loads(rendered.stdout), project)), encoding="utf-8")
        lab = (*compose, "-f", str(path))
        previous = json.loads(path.read_text(encoding="utf-8"))
        grafana = previous["services"]["grafana"]
        grafana.pop("configs")
        grafana["environment"] = {"GF_SECURITY_ADMIN_PASSWORD": "grafana-test-admin"}
        grafana["volumes"] = [volume for volume in grafana["volumes"] if volume["target"] == "/var/lib/grafana"]
        base = path.with_name("previous.json")
        base.write_text(json.dumps(previous), encoding="utf-8")
        legacy = (*compose, "-f", str(base))
        fallback = (*legacy, "-f", str(APP / "grafana/rollback.compose.yml"))
        try:
            seed_local_datasource(legacy)
            docker(*lab, "up", "-d", "--build")
            verify_grafana(lab)
            verify_supervision(lab)
            verify_rollback(fallback, lab)
        except Exception:
            docker(*lab, "logs", "--tail", "20")
            raise
        finally:
            docker(*lab, "down", "-v", "--rmi", "local")


if __name__ == "__main__":
    test()
    print("Tableaux Grafana, QoS PostgreSQL, Explore Loki et Jaeger, accès Senzio, alerte TURN et rollback vérifiés.")

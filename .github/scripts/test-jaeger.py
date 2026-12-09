#!/usr/bin/env python3
"""Vérifie une trace HTTP et ses opérations PostgreSQL avec Jaeger et Grafana."""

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
BACKEND_PROBE = """
import { buildApp } from './dist/app.js';
import { getPool, withTransaction } from './dist/shared/index.js';
import { startTracing, traceDatabase } from './dist/tracing.js';

const tracing = startTracing();
const db = traceDatabase(getPool());
await db.query('SELECT 1');
const app = buildApp({ db, traceRequests: !!tracing, authenticate: async () => ({}) });
app.addHook('onClose', () => tracing.shutdown());
app.post('/trace-check/:id', async (request) => {
  await db.query('SELECT 1');
  return withTransaction(async (client) => {
    const result = await client.query('SELECT $1::text AS value /* otel-test-sql */', [request.body.value]);
    return result.rows[0];
  }, db);
});
await app.listen({ host: '0.0.0.0', port: 3000 });
process.once('SIGTERM', () => app.close());
"""


def docker(*args, **options):
    return subprocess.run(("docker", *args), cwd=ROOT, timeout=300, check=True, text=True, **options)


def fetch(url, **options):
    with urlopen(Request(url, **options), timeout=4) as response:
        return json.load(response)


def wait_for(description, check):
    deadline = time.monotonic() + 60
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
    address = docker(*lab, "port", service, port, capture_output=True).stdout.strip()
    return f"http://{address}"


def tags(span):
    return {tag["key"]: tag["value"] for tag in span["tags"]}


def verify_trace(record):
    spans = record["spans"]
    http, = (span for span in spans if span["operationName"] == "POST /trace-check/:id")
    assert tags(http)["http.response.status_code"] == 200
    assert tags(http)["http.route"] == "/trace-check/:id"
    database = [span for span in spans if tags(span).get("db.system.name") == "postgresql"]
    assert sorted(tags(span)["db.operation.name"] for span in database) == ["BEGIN", "COMMIT", "SELECT", "SELECT"]
    for span in database:
        assert span["traceID"] == http["traceID"]
        assert any(ref["refType"] == "CHILD_OF" and ref["spanID"] == http["spanID"] for ref in span["references"])
    data = json.dumps(record)
    for marker in ("otel-test-path", "otel-test-query", "otel-test-token", "otel-test-sql", "otel-test-body"):
        assert marker not in data, f"Marqueur de test retrouvé dans une trace : {marker}"


def test():
    project = f"senzio-jaeger-test-{uuid4().hex[:8]}"
    compose = ("compose", "-p", project)
    rendered = docker(*compose, "--env-file", str(APP / ".env.example"), "-f", str(APP / "docker-compose.yml"),
                      "config", "--format", "json", capture_output=True,
                      env=dict(os.environ, OTEL_TRACES_SAMPLER_ARG="1"))
    config = json.loads(rendered.stdout)
    source = config["services"]
    services = {name: source[name] for name in ("jaeger", "grafana")}
    services["jaeger"]["ports"] = ["127.0.0.1::16686"]
    services["jaeger"]["volumes"] = ["jaeger_data:/tmp"]
    services["grafana"]["ports"] = ["127.0.0.1::3000"]
    services["grafana"]["networks"] = ["private"]
    services["grafana"].pop("labels", None)
    services["grafana"]["environment"] = {"GF_SECURITY_ADMIN_PASSWORD": "jaeger-test-admin"}
    services["grafana"]["configs"] = [mount for mount in services["grafana"]["configs"] if mount["source"] == "grafana-jaeger"]
    services["grafana"]["volumes"] = [mount for mount in services["grafana"]["volumes"] if mount["source"] == "grafana_data"]
    services["postgres"] = {
        "image": "postgres:17-alpine",
        "environment": {"POSTGRES_PASSWORD": "jaeger-test-postgres"},
        "healthcheck": {
            "test": ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "postgres"],
            "interval": "1s", "retries": 30,
        },
        "networks": ["private"],
    }
    trace_env = {key: value for key, value in source["backend"]["environment"].items() if key.startswith("OTEL_")}
    services["backend"] = {
        "build": {"context": str(ROOT / "apps/backend")},
        "command": ["node", "--input-type=module", "-e", BACKEND_PROBE],
        "environment": dict(trace_env, DATABASE_URL="postgres://postgres:jaeger-test-postgres@postgres:5432/postgres"),
        "depends_on": {"postgres": {"condition": "service_healthy"}},
        "ports": ["127.0.0.1::3000"],
        "networks": ["private"],
    }

    with tempfile.TemporaryDirectory(prefix=project) as directory:
        path = Path(directory) / "compose.json"
        path.write_text(json.dumps({
            "services": services,
            "networks": {"private": {}},
            "configs": {name: config["configs"][name] for name in ("jaeger", "grafana-jaeger")},
            "volumes": {"jaeger_data": {}, "grafana_data": {}},
        }), encoding="utf-8")
        lab = (*compose, "-f", str(path))
        try:
            docker(*lab, "up", "-d", "--build")
            jaeger = service_url(lab, "jaeger", "16686")
            grafana = service_url(lab, "grafana", "3000")
            backend = service_url(lab, "backend", "3000")
            wait_for("backend prêt", lambda: fetch(backend + "/health")["status"] == "ok")
            wait_for("Jaeger prêt", lambda: "data" in fetch(jaeger + "/api/services"))
            wait_for("Grafana prêt", lambda: fetch(grafana + "/api/health")["database"] == "ok")

            response = fetch(
                backend + "/trace-check/otel-test-path?query=otel-test-query",
                data=b'{"value":"otel-test-body"}',
                headers={"Content-Type": "application/json", "Authorization": "Bearer otel-test-token"},
            )
            assert response["value"] == "otel-test-body"
            service = trace_env["OTEL_SERVICE_NAME"]
            query = urlencode({"service": service, "operation": "POST /trace-check/:id", "lookback": "1h"})
            traces = wait_for("trace HTTP et PostgreSQL dans Jaeger", lambda: fetch(f"{jaeger}/api/traces?{query}")["data"])
            verify_trace(traces[0])
            trace_id = traces[0]["traceID"]

            auth = base64.b64encode(b"admin:jaeger-test-admin").decode()
            grafana_headers = {"Authorization": f"Basic {auth}", "Content-Type": "application/json"}
            folder = fetch(grafana + "/api/folders", data=b'{"title":"Test de persistance"}', headers=grafana_headers)
            now_ms = int(time.time() * 1_000)
            search = {
                "from": str(now_ms - 300_000), "to": str(now_ms),
                "queries": [{"refId": "A", "datasource": {"uid": "senzio-jaeger", "type": "jaeger"},
                             "queryType": "search", "service": service, "operation": "POST /trace-check/:id",
                             "limit": 10}],
            }
            result = fetch(grafana + "/api/ds/query", data=json.dumps(search).encode(),
                           headers=grafana_headers)["results"]["A"]
            assert trace_id in json.dumps(result["frames"]), result

            docker(*lab, "up", "-d", "--force-recreate", "--no-deps", "jaeger", "grafana")
            jaeger = service_url(lab, "jaeger", "16686")
            grafana = service_url(lab, "grafana", "3000")
            persisted = wait_for("trace conservée après recréation de Jaeger", lambda: fetch(
                f"{jaeger}/api/traces/{trace_id}",
            )["data"])
            verify_trace(persisted[0])
            wait_for("Grafana prêt après recréation", lambda: fetch(grafana + "/api/health")["database"] == "ok")
            restored_folder = fetch(f"{grafana}/api/folders/{folder['uid']}", headers=grafana_headers)
            assert restored_folder["title"] == folder["title"], restored_folder
        except Exception:
            docker(*lab, "logs", "--tail", "45")
            raise
        finally:
            docker(*lab, "down", "-v", "--rmi", "local")


if __name__ == "__main__":
    test()
    print("Trace Jaeger vérifiée : HTTP, PostgreSQL, Grafana, confidentialité et persistance.")

#!/usr/bin/env python3
"""Vérifie la collecte de vrais journaux Docker avec la configuration de la VM APP."""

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
LABELS = '{environment="test", service_name="backend"}'
FRONTEND_LABELS = '{environment="test", service_name="frontend"}'


def docker(*args, **options):
    return subprocess.run(("docker", *args), cwd=ROOT, timeout=300, check=True, text=True, **options)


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


def fetch(url, **options):
    with urlopen(Request(url, **options), timeout=3) as response:
        return response.read().decode()


def expect_http_error(url, status, **options):
    try:
        fetch(url, **options)
    except HTTPError as error:
        with error:
            assert error.code == status, error
            return error.read()
    raise AssertionError(f"Le serveur devait répondre HTTP {status}.")


def query(loki, expression):
    params = urlencode({"query": expression, "since": "5m"})
    result = json.loads(fetch(f"{loki}/loki/api/v1/query_range?{params}"))
    assert result["status"] == "success", result
    return [entry[1] for stream in result["data"]["result"] for entry in stream["values"]]


def service_url(lab, service, port):
    address = docker(*lab, "port", service, port, capture_output=True).stdout.strip()
    return f"http://{address}"


def test():
    project = f"senzio-loki-test-{uuid4().hex[:8]}"
    compose = ("compose", "-p", project)
    rendered = docker(*compose, "--env-file", str(APP / ".env.example"), "-f", str(APP / "docker-compose.yml"),
                      "config", "--format", "json", capture_output=True,
                      env=dict(os.environ, LOG_ENVIRONMENT="test"))
    config = json.loads(rendered.stdout)
    source = config["services"]
    services = {name: source[name] for name in ("loki", "alloy")}
    services["loki"]["ports"] = ["127.0.0.1::3100"]
    services["loki"]["volumes"] = ["loki_data:/loki"]
    # Un jeton de test permet d'atteindre le 404 du backend sans Entra ni BDD.
    services["backend"] = {
        "build": {"context": str(ROOT / "apps/backend")},
        "command": ["node", "--input-type=module", "-e",
                    "import { buildApp } from './dist/app.js';"
                    "import { AuthError } from './dist/entrypoints/index.js';"
                    "const authenticate = async (token) => {"
                    "  if (token === 'loki-test-allowed') return { user: {} };"
                    "  throw new AuthError(401, 'invalid_token', 'Jeton de test invalide.');"
                    "};"
                    "await buildApp({ authenticate }).listen({ host: '0.0.0.0', port: 3000 });"],
        "ports": ["127.0.0.1::3000"],
        "logging": source["backend"]["logging"],
        "networks": ["private"],
    }
    services["frontend"] = {
        "build": {"context": str(ROOT / "apps/frontend")},
        "ports": ["127.0.0.1::80"],
        "logging": source["frontend"]["logging"],
        "networks": ["private"],
    }

    with tempfile.TemporaryDirectory(prefix=project) as directory:
        path = Path(directory) / "compose.json"
        path.write_text(json.dumps({
            "services": services,
            "networks": {"private": {}},
            "configs": {name: config["configs"][name] for name in ("loki", "alloy")},
            "volumes": {"loki_data": {}, "alloy_data": {}},
        }), encoding="utf-8")
        lab = (*compose, "-f", str(path))
        try:
            docker(*lab, "up", "-d", "--build")
            loki = service_url(lab, "loki", "3100")
            backend = service_url(lab, "backend", "3000")
            frontend = service_url(lab, "frontend", "80")
            wait_for("backend disponible", lambda: json.loads(fetch(backend + "/health"))["status"] == "ok")
            wait_for("frontend disponible", lambda: 'id="app"' in fetch(frontend + "/"))
            denied = expect_http_error(
                backend + "/api/v1/me?query=loki-test-query", 401,
                headers={"Authorization": "Bearer loki-test-token"},
            )
            assert json.loads(denied)["code"] == "invalid_token"
            expect_http_error(
                backend + "/api/v1/loki-test-missing?query=loki-test-backend-404", 404,
                headers={"Authorization": "Bearer loki-test-allowed"},
            )
            expect_http_error(
                frontend + "/assets/loki-test-missing.js?query=loki-test-nginx-query", 404,
                headers={"Referer": "https://example.test/?query=loki-test-nginx-referer"},
            )

            event_query = LABELS + ' | log_level="40" | request_id!="" | json | event="security.auth_denied"'
            events = wait_for("événement de sécurité avec niveau et ID de requête", lambda: query(loki, event_query))
            event = json.loads(events[0])
            assert event["code"] == "invalid_token" and event["reqId"], event
            wait_for("requête HTTP normale", lambda: query(loki, LABELS + ' | json | res_statusCode="200"'))
            wait_for("404 Fastify collecté", lambda: query(loki, LABELS + ' | json | res_statusCode="404"'))
            access_query = FRONTEND_LABELS + ' | json | status="404" | path="/assets/loki-test-missing.js"'
            wait_for("404 Nginx collecté", lambda: query(loki, access_query))
            raw_logs = "\n".join(query(loki, LABELS) + query(loki, FRONTEND_LABELS))
            for marker in ("loki-test-token", "loki-test-query", "loki-test-allowed", "loki-test-backend-404",
                           "loki-test-nginx-query", "loki-test-nginx-referer"):
                assert marker not in raw_logs, f"Marqueur de test retrouvé dans Loki : {marker}"

            docker(*lab, "up", "-d", "--force-recreate", "--no-deps", "loki")
            loki = service_url(lab, "loki", "3100")
            wait_for("journal conservé après recréation de Loki", lambda: query(loki, event_query))
        except Exception:
            docker(*lab, "logs", "--tail", "60")
            raise
        finally:
            docker(*lab, "down", "-v", "--rmi", "local")


if __name__ == "__main__":
    test()
    print("Collecte Loki vérifiée : HTTP, sécurité, 404 Fastify et Nginx, métadonnées et persistance.")

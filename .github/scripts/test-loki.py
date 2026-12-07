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
    # Exécuter le backend compilé avec le refus d'authentification par défaut, sans Entra ni BDD.
    services["backend"] = {
        "build": {"context": str(ROOT / "apps/backend")},
        "command": ["node", "--input-type=module", "-e",
                    "import { buildApp } from './dist/app.js';"
                    "await buildApp().listen({ host: '0.0.0.0', port: 3000 });"],
        "ports": ["127.0.0.1::3000"],
        "logging": source["backend"]["logging"],
        "networks": ["private"],
    }
    services["frontend"] = {
        "image": "node:26-alpine",
        "command": ["node", "-e", "console.log('frontend-loki-test'); setInterval(() => {}, 60000);"],
        "logging": source["frontend"]["logging"],
        "networks": ["private"],
    }

    with tempfile.TemporaryDirectory(prefix=project) as directory:
        path = Path(directory) / "compose.json"
        path.write_text(json.dumps({
            "services": services,
            "networks": {"private": {}},
            "configs": {name: config["configs"][name] for name in ("loki", "alloy")},
            "volumes": {name: config["volumes"][name] for name in ("loki_data", "alloy_data")},
        }), encoding="utf-8")
        lab = (*compose, "-f", str(path))
        try:
            docker(*lab, "up", "-d", "--build")
            loki = service_url(lab, "loki", "3100")
            backend = service_url(lab, "backend", "3000")
            wait_for("backend disponible", lambda: json.loads(fetch(backend + "/health"))["status"] == "ok")
            try:
                fetch(backend + "/api/v1/me?query=loki-test-query", headers={"Authorization": "Bearer loki-test-token"})
                raise AssertionError("Le backend devait refuser l'authentification.")
            except HTTPError as error:
                assert error.code == 401, error
                assert json.load(error)["code"] == "invalid_token"

            event_query = LABELS + ' | log_level="40" | request_id!="" | json | event="security.auth_denied"'
            events = wait_for("événement de sécurité avec niveau et ID de requête", lambda: query(loki, event_query))
            event = json.loads(events[0])
            assert event["code"] == "invalid_token" and event["reqId"], event
            wait_for("requête HTTP normale", lambda: query(loki, LABELS + ' | json | res_statusCode="200"'))
            wait_for("journal texte du frontend", lambda: query(loki, '{environment="test", service_name="frontend"} |= "frontend-loki-test"'))
            raw_logs = "\n".join(query(loki, LABELS))
            assert "loki-test-token" not in raw_logs and "loki-test-query" not in raw_logs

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
    print("Collecte Loki vérifiée : HTTP, sécurité, frontend, métadonnées et persistance.")

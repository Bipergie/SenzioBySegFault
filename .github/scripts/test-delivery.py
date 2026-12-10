#!/usr/bin/env python3
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[2]
OLD_IMAGE = "registry.example/backend@sha256:" + "a" * 64
NEW_IMAGE = "registry.example/backend@sha256:" + "b" * 64
RETRY_IMAGE = "registry.example/backend@sha256:" + "c" * 64
OLD = "10-1"
NEW = "11-1"
RETRY = "11-2"
HEAD = "1" * 40
TURN_LOGIN = "2000000000:ZYjdZPVspo-e5HpWAcK4kHpOXNshLoh4TUAGxu7S9Dc"


def fake_command(tool, args):
    """Run the release scripts unchanged against local stand-ins for external commands."""
    import base64
    import shlex

    root = Path(os.environ["SENZIO_DEPLOY_ROOT"])
    fixture = root.parent
    stack = os.environ.get("TEST_STACK", "")

    def log(event):
        with (fixture / "events").open("a") as out:
            print(event, file=out)

    mount_dir = "/mnt/senzio/observability"
    mount_unit = "mnt-senzio-observability.mount"
    mounted = fixture / "observability-mounted"
    cipher_schema = fixture / "cipher-schema"
    if tool == "install":
        if args[-1] == f"/etc/systemd/system/{mount_unit}":
            unit = Path(args[-2]).read_text()
            assert f"Where={mount_dir}\n" in unit and "Before=docker.service" in unit
            assert "What=/dev/disk/by-id/google-senzio-observability" in unit
            return 0
        if args[-1] == mount_dir or args[-1].startswith(mount_dir + "/"):
            log(f"prepare {args[-1]}")
            return 0
        return subprocess.run([os.environ["TEST_INSTALL"], *args]).returncode
    if tool == "lsblk":
        assert args[-1] == "/dev/disk/by-id/google-senzio-observability"
        print("252:16")
        return 0
    if tool == "mountpoint":
        return 0 if mounted.exists() else 1
    if tool == "wipefs":
        if not os.environ.get("BLANK_OBSERVABILITY_DISK"):
            print("ext4")
        return 0
    if tool == "mkfs.ext4":
        assert args[-1] == "/dev/disk/by-id/google-senzio-observability"
        log("format observability disk")
        return 0
    if tool == "blkid":
        print("ext4")
        return 0
    if tool == "findmnt":
        assert mounted.exists() and args[-1] == mount_dir
        print("252:0 ext4" if os.environ.get("WRONG_OBSERVABILITY_MOUNT") else "252:16 ext4")
        return 0
    if tool == "systemctl" and args == ["enable", "--now", mount_unit]:
        mounted.touch()
        return 0

    if tool == "gcloud":
        command = args[args.index("--command") + 1]
        if command == "true":
            return 0
        parts = shlex.split(command)
        stack, action, release, _previous, _expected_pending = parts[-5:]
        log(f"{stack} {action} {release}")
        return subprocess.run(parts[2:], env=dict(os.environ, TEST_STACK=stack)).returncode

    if tool == "curl":
        url = urlsplit(next(arg for arg in args if arg.startswith(("http://", "https://"))))
        origin = (url.scheme, url.hostname)
        if origin == ("https", "api.github.com") and url.path.endswith("/git/ref/heads/main"):
            print(json.dumps({"object": {"sha": (fixture / "main-head").read_text()}}))
        elif origin == ("http", "metadata.google.internal") and url.path.endswith("/default/token"):
            print('{"access_token":"fake-token"}')
        elif origin == ("https", "secretmanager.googleapis.com"):
            version = int(url.path.rsplit("/", 1)[-1].removesuffix(":access"))
            if "/senzio-message-encryption-key/" in url.path:
                assert stack == "app" and version == 3
            value = base64.b64encode((str(version) * 64).encode()).decode()
            print(json.dumps({"payload": {"data": value}}))
        elif origin == ("https", "app.example.com") and url.path == "/health":
            print('{"status":"ok"}')
        elif origin == ("https", "app.example.com") and url.path == "/":
            if os.environ.get("FAIL_FRONTEND"):
                return 22
            Path(args[args.index("-o") + 1]).write_text('<html><div id="app"></div></html>')
            print("200")
        elif origin == ("http", "127.0.0.1") and url.port == 3100 and url.path == "/ready":
            print("ready")
        elif origin == ("http", "127.0.0.1") and url.port == 16686 and url.path == "/api/services":
            print('{"data":[]}')
        elif origin == ("http", "127.0.0.1") and url.port == 3001 and url.path == "/api/health":
            if os.environ.get("FAIL_GRAFANA"):
                return 22
            print('{"database":"ok"}')
        elif origin == ("http", "127.0.0.1") and url.port == 3100 and url.path == "/loki/api/v1/query_range":
            assert any(arg.startswith('query={service_name="frontend"} | json | path="/assets/senzio-observability-')
                       for arg in args)
            assert "frontend observability request" in (fixture / "events").read_text().splitlines()
            records = [] if os.environ.get("FAIL_ALLOY") else [{"values": [["0", "log"]]}]
            print(json.dumps({"status": "success", "data": {"result": records}}))
        else:
            raise ValueError("URL inattendue dans le test de livraison")
        return 0

    if tool == "terraform":
        command = args[1]
        if command == "output" and len(args) == 3:
            print(json.dumps({
                "deployment": {"value": {"zone": "europe-west9-a", "domain": "app.example.com"}},
                "files_bucket": {"value": "files-from-terraform"},
                "cloud_sql": {"value": {"connection_name": "senzio-test:europe-west9:db",
                                        "iam_user": "app@senzio-test.iam", "database": "senzio"}},
                "vm_addresses": {"value": {
                    "app": {"private_ip": "10.10.0.10"},
                    "turn": {"public_ip": "192.0.2.20", "private_ip": "10.10.0.20"},
                }},
            }))
        elif command == "output":
            print('["ns.example.com."]' if args[-1] == "dns_name_servers" else '{"iam_user":"app"}')
        else:
            log(command)
            if command == "plan" and os.environ.get("PUSH_DURING_PLAN"):
                (fixture / "main-head").write_text("2" * 40)
        return 0

    if tool == "docker" and "--env-file" in args:
        env_file = Path(args[args.index("--env-file") + 1])
        config = dict(line.split("=", 1) for line in env_file.read_text().splitlines())
        release = env_file.parent.name
        compose_file = env_file.with_name("docker-compose.yml")
        if "--images" in args:
            print(config.get("BACKEND_IMAGE", OLD_IMAGE))
        elif "config" in args and "--format" in args:
            services = {stack: {"image": config.get("BACKEND_IMAGE", OLD_IMAGE)}}
            compose_text = compose_file.read_text()
            if stack == "app" and "  grafana:\n" in compose_text:
                target = "/etc/grafana/provisioning/alerting/senzio.yml"
                services["grafana"] = {
                    "image": OLD_IMAGE,
                    "configs": [{"target": target}] if target in compose_text else [],
                }
            print(json.dumps({"services": services}))
        elif "ps" in args:
            print("running-container")
        elif "SQL_CHECK_MODE=rollback-compatibility" in args:
            assert stack == "app" and release != OLD
            if os.environ.get("FAIL_ROLLBACK_CHECK"):
                return 1
            print("incompatible" if cipher_schema.exists() else "compatible")
        elif "SQL_CHECK_MODE=application" in args and cipher_schema.exists():
            assert stack == "app" and release != OLD
            if os.environ.get("FAIL_ENCRYPTION_KEY"):
                print("MESSAGE_ENCRYPTION_KEY ne correspond pas à la clé utilisée pour cette base.", file=sys.stderr)
                return 1
        elif "dist/db/migrate-cli.js" in args:
            assert os.environ["MESSAGE_ENCRYPTION_KEY"] == "3" * 64
            log(f"{stack} migration {release}")
            if os.environ.get("FAIL_MIGRATION"):
                return 1
            if os.environ.get("APPLY_ENCRYPTION"):
                cipher_schema.touch()
        elif "dist/modules/files/check-storage-cli.js" in args:
            assert stack == "app" and "exec" in args and "backend" in args
            assert config["GCS_FILES_BUCKET"] == "files-from-terraform"
            log("GCS probe")
            return 1 if os.environ.get("FAIL_GCS") else 0
        elif "exec" in args and "frontend" in args:
            assert args[-1] == f"http://127.0.0.1/assets/senzio-observability-{release}.txt"
            log("frontend observability request")
            return 1  # Le frontend répond 404, puis Alloy collecte le journal.
        elif "exec" in args:
            domain = config["TURN_DOMAIN"]
            assert stack == "app" and domain == "turn.app.example.com"
            assert "backend" in args and "node" in args and args[-1] == release
            assert any("createTurnCredentialsIssuer" in arg for arg in args)
            print(json.dumps({
                "username": TURN_LOGIN,
                "credential": "fixture",
                "ttl": 3600,
                "uris": [f"stun:{domain}:3478", f"turn:{domain}:3478?transport=udp", f"turn:{domain}:3478?transport=tcp"],
            }))
        elif "pull" in args and release != OLD and os.environ.get("FAIL_PREPARE") == stack:
            return 1
        elif "up" in args and "--wait" in args:
            if os.environ.get("FAIL_RESTORE") == stack and release == OLD:
                return 1
            expected_hmac = ("1" if release == OLD else "2") * 64
            assert os.environ["TURN_HMAC_SECRET"] == expected_hmac
            assert os.environ["MESSAGE_ENCRYPTION_KEY"] == ("3" * 64 if stack == "app" and release != OLD else "")
            overlays = [Path(path) for flag, path in zip(args, args[1:]) if flag == "-f"]
            if any(path.name == "rollback.compose.yml" for path in overlays):
                assert stack == "app" and release == OLD and "--remove-orphans" in args
                assert "deleteRules:" in overlays[-1].read_text()
                assert any(path.name == "grafana-data.yml" for path in overlays)
                log("app grafana alert cleanup")
            running = root / stack / "running"
            running.write_text(f"{release} {config.get('BACKEND_IMAGE', '-')}")
            exporter = root / stack / "node-exporter"
            if "  node-exporter:" in compose_file.read_text().splitlines():
                exporter.touch()
                log(f"{stack} node-exporter started {release}")
            elif "--remove-orphans" in args:
                exporter.unlink(missing_ok=True)
        elif "stop" in args:
            (root / stack / "running").unlink(missing_ok=True)
            (root / stack / "node-exporter").unlink(missing_ok=True)
        return 0

    if tool == "docker" and args[0] == "ps":
        if (root / stack / "running").exists():
            print("running-container")
        return 0
    if tool == "docker" and args[0] == "image":
        print("image-id")
        return 0
    if tool == "docker" and args[0] == "inspect":
        print("true image-id")
        return 0
    if tool == "python":
        credentials = json.load(sys.stdin)
        assert args[-2:] == ["turn.app.example.com", "192.0.2.20"]
        assert credentials["username"] == TURN_LOGIN and credentials["credential"]
        log("TURN probe")
        return 1 if os.environ.get("FAIL_TURN") else 0
    if tool == "docker" and args[0] == "login":
        assert sys.stdin.read() == "fake-token"
    if tool in {"docker", "systemctl", "ssh-keygen", "sleep"}:
        return 0
    raise ValueError(f"Commande de test inconnue : {tool}")


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.root = self.folder / "deploy"
        self.journal = self.root / "app" / "deployment-state"
        (self.folder / "main-head").write_text(HEAD)
        self.events = self.folder / "events"
        self.events.touch()
        self.env = dict(os.environ, SENZIO_DEPLOY_ROOT=str(self.root), GITHUB_SHA=HEAD,
                        TEST_INSTALL=shutil.which("install"),
                        GITHUB_RUN_ID="11", GITHUB_RUN_ATTEMPT="1", GITHUB_REPOSITORY="example/senzio",
                        GITHUB_API_URL="https://api.github.com", GITHUB_TOKEN="fake",
                        GITHUB_STEP_SUMMARY=str(self.folder / "summary"), RUNNER_TEMP=tmp.name,
                        TF_STATE_BUCKET="state-test", GCP_PROJECT="senzio-test", GCP_REGISTRY="registry.example",
                        ACME_EMAIL="ci@example.com", TURN_SECRET_VERSION="2", MESSAGE_ENCRYPTION_KEY_VERSION="3",
                        FRONTEND_IMAGE=NEW_IMAGE,
                        BACKEND_IMAGE=NEW_IMAGE,
                        ENTRA_TENANT_ID="common", ENTRA_API_CLIENT_ID="fake")
        bin_path = self.folder / "bin"
        bin_path.mkdir()
        self.env["PATH"] = f"{bin_path}:{self.env['PATH']}"
        stub = bin_path / "stub"
        stub.write_text(
            f"#!{sys.executable}\n"
            "import runpy, sys\n"
            f"sys.exit(runpy.run_path({str(Path(__file__).resolve())!r})['fake_command']"
            "(sys.argv[0].rsplit('/', 1)[-1], sys.argv[1:]))\n"
        )
        stub.chmod(0o700)
        for command in ("blkid", "curl", "docker", "findmnt", "gcloud", "install", "lsblk", "mkfs.ext4",
                        "mountpoint", "python", "sleep", "ssh-keygen", "systemctl", "terraform", "wipefs"):
            (bin_path / command).symlink_to(stub)

    def seed_previous(self):
        for stack in ("app", "turn"):
            location = self.root / stack / "releases" / OLD
            location.mkdir(parents=True)
            (location / "docker-compose.yml").write_text("services: {}\n")
            (location / "compose.env").write_text(
                "GCP_PROJECT=senzio-test\nGCP_REGISTRY=registry.example\nTURN_SECRET_VERSION=1\n"
                + (f"BACKEND_IMAGE={OLD_IMAGE}\n" if stack == "app" else "")
            )
            (self.root / stack / "running").write_text(f"{OLD} {OLD_IMAGE if stack == 'app' else '-'}")
        self.journal.write_text(f"{OLD} none\n")

    def script(self, name, **options):
        return subprocess.run(
            ["bash", f".github/scripts/{name}.sh"], cwd=ROOT, env=dict(self.env, **options),
            capture_output=True, text=True, timeout=30,
        )

    def assert_previous_restored(self):
        self.assertEqual(self.journal.read_text(), f"{OLD} none\n")
        self.assertEqual((self.root / "app" / "running").read_text(), f"{OLD} {OLD_IMAGE}")
        self.assertEqual((self.root / "turn" / "running").read_text(), f"{OLD} -")

    def test_failed_migration_after_turn_switch_restores_both(self):
        self.seed_previous()
        result = self.script("deploy-iap", FAIL_MIGRATION="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Bascule de APP en échec", result.stderr)
        events = self.events.read_text().splitlines()
        expected = [f"turn preflight {OLD}", f"turn prepare {NEW}", f"app preflight {OLD}", f"app prepare {NEW}",
                    f"turn activate {NEW}", f"app activate {NEW}", f"app migration {NEW}",
                    f"turn restore {OLD}", f"app restore {OLD}", f"app clear {NEW}"]
        self.assertEqual([event for event in events if event in expected], expected)
        self.assert_previous_restored()

    def test_failing_smoke_checks_do_not_validate_candidate(self):
        self.seed_previous()
        for option, message in (("FAIL_FRONTEND", "Frontend inaccessible"),
                                ("FAIL_TURN", "Sonde STUN/TURN en échec"),
                                ("FAIL_GCS", "Sonde Cloud Storage en échec"),
                                ("FAIL_GRAFANA", "Sonde Grafana en échec"),
                                ("FAIL_ALLOY", "Le journal de livraison est introuvable")):
            with self.subTest(option=option):
                result = self.script("deploy-iap", **{option: "1"})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
                self.assert_previous_restored()

    def test_rollback_removes_node_exporter_from_both_stacks(self):
        self.seed_previous()
        result = self.script("deploy-iap", FAIL_FRONTEND="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Frontend inaccessible", result.stderr)
        self.assert_previous_restored()
        events = self.events.read_text().splitlines()
        for stack in ("app", "turn"):
            with self.subTest(stack=stack):
                self.assertIn(f"{stack} node-exporter started {NEW}", events)
                self.assertFalse((self.root / stack / "node-exporter").exists())

    def test_rollback_only_cleans_grafana_alerts_when_the_restored_release_lacks_obs03(self):
        self.seed_previous()
        app = self.root / "app"
        (app / "grafana-data-ready").touch()
        old_compose = app / "releases" / OLD / "docker-compose.yml"
        grafana = f"services:\n  grafana:\n    image: {OLD_IMAGE}\n"
        for provisioned in (False, True):
            with self.subTest(provisioned=provisioned):
                configs = ""
                if provisioned:
                    configs = ("    configs:\n      - source: grafana-alerts\n"
                               "        target: /etc/grafana/provisioning/alerting/senzio.yml\n")
                old_compose.write_text(grafana + configs)
                self.events.write_text("")
                result = self.script("deploy-iap", FAIL_FRONTEND="1")
                self.assertIn("Frontend inaccessible", result.stderr)
                self.assert_previous_restored()
                self.assertEqual("app grafana alert cleanup" in self.events.read_text().splitlines(), not provisioned)

    def test_rollback_before_copy_preserves_legacy_grafana(self):
        self.seed_previous()
        old_compose = self.root / "app" / "releases" / OLD / "docker-compose.yml"
        old_compose.write_text(f"services:\n  grafana:\n    image: {OLD_IMAGE}\n")
        result = self.script("deploy-iap", FAIL_MIGRATION="1")
        self.assertIn("Bascule de APP en échec", result.stderr)
        self.assert_previous_restored()
        self.assertNotIn("app grafana alert cleanup", self.events.read_text())

    def test_app_preparation_rejects_an_unexpected_storage_mount(self):
        self.seed_previous()
        result = self.script("deploy-iap", WRONG_OBSERVABILITY_MOUNT="1")
        self.assertIn("Le disque dédié d’observabilité n’est pas monté", result.stderr)
        self.assert_previous_restored()
        self.assertNotIn("prepare /mnt/senzio/observability/loki", self.events.read_text())

    def test_successful_first_deploy_commits_state(self):
        result = self.script("deploy-iap", BLANK_OBSERVABILITY_DISK="1")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.journal.read_text(), f"{NEW} none\n")
        self.assertEqual((self.root / "turn" / "running").read_text(), f"{NEW} -")
        self.assertEqual((self.root / "app" / "running").read_text(), f"{NEW} {NEW_IMAGE}")
        app_env = (self.root / "app" / "releases" / NEW / "compose.env").read_text().splitlines()
        self.assertIn("APP_PRIVATE_IP=10.10.0.10", app_env)
        self.assertIn("TURN_PRIVATE_IP=10.10.0.20", app_env)
        self.assertIn("GCS_FILES_BUCKET=files-from-terraform", app_env)
        self.assertIn("MESSAGE_ENCRYPTION_KEY_VERSION=3", app_env)
        self.assertIn("GCS probe", self.events.read_text())
        self.assertIn("format observability disk", self.events.read_text())
        self.assertIn("Collecte du journal de livraison", result.stdout)
        provisioned = self.root / "app" / "releases" / NEW / "grafana"
        for config in ("datasources.yml", "dashboards.yml", "alerts.yml", "dashboards/infrastructure.json"):
            self.assertTrue((provisioned / config).is_file(), config)
            self.assertTrue((provisioned / config).stat().st_mode & 0o004, config)

    def test_failed_first_deploy_stops_both_stacks(self):
        result = self.script("deploy-iap", FAIL_MIGRATION="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.journal.read_text(), "none none\n")
        self.assertFalse((self.root / "turn" / "running").exists())
        self.assertFalse((self.root / "app" / "running").exists())

    def test_retry_after_encryption_migration_activates_and_validates_both_stacks(self):
        self.seed_previous()
        result = self.script("deploy-iap", FAIL_GCS="1", APPLY_ENCRYPTION="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("La version APP de repli est antérieure au chiffrement", result.stderr)
        self.assertEqual(self.journal.read_text(), f"{OLD} {NEW}\n")
        self.assertEqual((self.root / "app" / "running").read_text(), f"{NEW} {NEW_IMAGE}")
        self.assertEqual((self.root / "turn" / "running").read_text(), f"{NEW} -")

        # Le journal d'une tentative exécutée avec l'ancien workflow peut déjà avoir restauré TURN.
        (self.root / "turn" / "running").write_text(f"{OLD} -")
        self.events.write_text("")
        result = self.script("deploy-iap", GITHUB_RUN_ATTEMPT="2", BACKEND_IMAGE=RETRY_IMAGE)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.journal.read_text(), f"{RETRY} none\n")
        self.assertEqual((self.root / "app" / "running").read_text(), f"{RETRY} {RETRY_IMAGE}")
        self.assertEqual((self.root / "turn" / "running").read_text(), f"{RETRY} -")
        events = self.events.read_text().splitlines()
        expected = [f"app rollback-compatibility {NEW}", f"turn prepare {RETRY}", f"app prepare {RETRY}",
                    f"app begin {RETRY}", f"turn activate {RETRY}", f"app activate {RETRY}",
                    f"app migration {RETRY}", "TURN probe", "GCS probe", f"app commit {RETRY}"]
        self.assertEqual([event for event in events if event in expected], expected)
        self.assertFalse(any(" restore " in event or " preflight " in event for event in events))

    def test_retry_keeps_pending_release_until_compatible_candidate_is_prepared(self):
        self.seed_previous()
        result = self.script("deploy-iap", FAIL_GCS="1", APPLY_ENCRYPTION="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.journal.read_text(), f"{OLD} {NEW}\n")

        for option, message in (("FAIL_ROLLBACK_CHECK", "Vérification de la compatibilité APP de repli en échec"),
                                ("FAIL_ENCRYPTION_KEY", "MESSAGE_ENCRYPTION_KEY ne correspond pas")):
            with self.subTest(option=option):
                self.events.write_text("")
                result = self.script("deploy-iap", GITHUB_RUN_ATTEMPT="2", **{option: "1"})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
                self.assertEqual(self.journal.read_text(), f"{OLD} {NEW}\n")
                self.assertEqual((self.root / "app" / "running").read_text(), f"{NEW} {NEW_IMAGE}")
                self.assertEqual((self.root / "turn" / "running").read_text(), f"{NEW} -")
                events = self.events.read_text().splitlines()
                self.assertNotIn(f"app begin {RETRY}", events)
                self.assertFalse(any(" restore " in event or " activate " in event for event in events))

    def test_retry_does_not_commit_when_turn_probe_still_fails(self):
        self.seed_previous()
        result = self.script("deploy-iap", FAIL_GCS="1", APPLY_ENCRYPTION="1")
        self.assertNotEqual(result.returncode, 0)
        result = self.script("deploy-iap", GITHUB_RUN_ATTEMPT="2", BACKEND_IMAGE=RETRY_IMAGE, FAIL_TURN="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Sonde STUN/TURN en échec", result.stderr)
        self.assertEqual(self.journal.read_text(), f"{OLD} {RETRY}\n")
        self.assertEqual((self.root / "app" / "running").read_text(), f"{RETRY} {RETRY_IMAGE}")
        self.assertEqual((self.root / "turn" / "running").read_text(), f"{RETRY} -")

    def test_prepare_failure_never_switches_a_stack(self):
        self.seed_previous()
        result = self.script("deploy-iap", FAIL_PREPARE="app")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Préparation de APP en échec avant la bascule", result.stderr)
        self.assertNotIn("activate", self.events.read_text())
        self.assert_previous_restored()

    def test_incomplete_rollback_keeps_journal_for_next_run(self):
        self.seed_previous()
        result = self.script("deploy-iap", FAIL_MIGRATION="1", FAIL_RESTORE="app")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.journal.read_text(), f"{OLD} {NEW}\n")
        result = self.script("deploy-iap", GITHUB_RUN_ATTEMPT="2", FAIL_MIGRATION="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"Reprise APP et TURN terminée (dernière version validée {OLD})", result.stdout)
        self.assert_previous_restored()

    def test_old_run_is_rejected_before_terraform(self):
        result = self.script("terraform-apply", GITHUB_SHA="0" * 40)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("mais main est à", result.stderr)
        self.assertEqual(self.events.read_text(), "")

    def test_main_advancing_during_plan_prevents_apply(self):
        result = self.script("terraform-apply", PUSH_DURING_PLAN="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.events.read_text().splitlines(), ["init", "plan"])

    def test_current_run_applies_terraform(self):
        result = self.script("terraform-apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.events.read_text().splitlines(), ["init", "plan", "apply"])


if __name__ == "__main__":
    unittest.main()

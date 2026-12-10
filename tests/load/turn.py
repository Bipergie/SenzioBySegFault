#!/usr/bin/env python3
"""Mesure cumulative des allocations et du trafic relayé par coturn."""

import argparse
import asyncio
from collections import Counter
import json
import math
from pathlib import Path
import secrets
import socket
import struct
import sys
import time
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from aioice import stun
from aioice.turn import create_turn_endpoint

RELAY_PORTS = range(49160, 49260)
REFUSALS = {"486", "508"}
RUN_ID = secrets.token_bytes(8)
HEADER = struct.Struct("!8scI")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def credentials(args):
    if args.credentials_file:
        with args.credentials_file.open() as file:
            entries = json.load(file)
    else:
        origin = urlsplit(args.app_url)
        if (origin.scheme not in {"http", "https"} or not origin.hostname or origin.username
                or origin.path not in {"", "/"} or origin.query or origin.fragment):
            raise ValueError("Origine APP invalide.")
        with args.fixtures_file.open() as file:
            fixtures = json.load(file)
        api = build_opener(NoRedirect())
        entries = []
        for fixture in fixtures:
            request = Request(args.app_url.rstrip("/") + "/api/v1/calls/turn-credentials",
                              headers={"Authorization": "Bearer " + fixture["token"]})
            with api.open(request, timeout=5) as response:
                entries.append(json.load(response))

    if not entries:
        raise ValueError("Aucun identifiant TURN.")
    aliases = set()
    uris = set()
    for entry in entries:
        expiry, separator, alias = entry["username"].partition(":")
        if not separator or not alias or not entry["credential"] or int(expiry) - time.time() < 120:
            raise ValueError("Identifiant TURN invalide ou expirant dans moins de deux minutes.")
        if alias in aliases:
            raise ValueError("Chaque compte de test doit avoir un pseudonyme TURN distinct.")
        aliases.add(alias)
        endpoints = [uri for uri in entry["uris"] if uri.startswith("turn:") and uri.endswith("?transport=udp")]
        if len(endpoints) != 1:
            raise ValueError("Un endpoint TURN UDP est requis par compte.")
        uris.add(endpoints[0])
    if len(uris) != 1:
        raise ValueError("Tous les comptes doivent utiliser le même relais.")
    return entries, urlsplit(uris.pop().replace("turn:", "turn://", 1))


class Media(asyncio.DatagramProtocol):
    def __init__(self):
        self.closed = asyncio.get_running_loop().create_future()
        self.peer = None
        self.sequence = 0
        self.pending = {}
        self.rtt = []

    def connection_made(self, transport):
        self.transport = transport
        self.address = transport.get_extra_info("sockname")

    def connection_lost(self, _error):
        if not self.closed.done():
            self.closed.set_result(None)

    def datagram_received(self, data, addr):
        if addr != self.peer or len(data) < HEADER.size or not data.startswith(RUN_ID):
            return
        _, mode, sequence = HEADER.unpack_from(data)
        if mode == b"q":
            response = HEADER.pack(RUN_ID, b"r", sequence) + data[HEADER.size:]
            self.transport.sendto(response, addr)
        elif mode == b"r":
            started = self.pending.pop(sequence, None)
            if started is not None:
                self.rtt.append((time.monotonic() - started) * 1000)

    def send(self, payload_size):
        self.sequence += 1
        data = HEADER.pack(RUN_ID, b"q", self.sequence).ljust(payload_size, b"\0")
        self.pending[self.sequence] = time.monotonic()
        self.transport.sendto(data, self.peer)


async def allocate(server, entry, delay):
    await asyncio.sleep(delay)
    started = time.monotonic()
    try:
        _, media = await create_turn_endpoint(Media, server, entry["username"], entry["credential"], lifetime=60)
    except stun.TransactionFailed as error:
        return None, str(error.response.attributes.get("ERROR-CODE", ["unknown"])[0]), None
    except stun.TransactionTimeout:
        return None, "timeout", None
    except OSError as error:
        return None, f"os_{error.errno}", None
    return media, None, (time.monotonic() - started) * 1000


def latency(values):
    if not values:
        return None
    ordered = sorted(values)
    count = len(ordered)
    return {
        "count": count,
        "p95_ms": round(ordered[math.ceil(0.95 * count) - 1], 3),
        "p99_ms": round(ordered[math.ceil(0.99 * count) - 1], 3),
        "max_ms": round(ordered[-1], 3),
    }


async def measure_media(active, args):
    peers = active[:len(active) // 2 * 2]
    if not peers:
        await asyncio.sleep(args.hold)
        return None

    for first, second in zip(peers[::2], peers[1::2]):
        first.peer, second.peer = second.address, first.address

    for peer in peers:
        peer.send(args.payload_bytes)
    await asyncio.sleep(1)
    for peer in peers:
        peer.pending.clear()
        peer.rtt.clear()

    interval = 1 / args.pps
    started = time.monotonic()
    ticks = 0
    while time.monotonic() - started < args.hold:
        tick = time.monotonic()
        for peer in peers:
            peer.send(args.payload_bytes)
        ticks += 1
        await asyncio.sleep(max(0, interval - (time.monotonic() - tick)))
    await asyncio.sleep(1)

    values = [value for peer in peers for value in peer.rtt]
    sent = ticks * len(peers)
    return {
        "paired_allocations": len(peers),
        "sent": sent,
        "received": len(values),
        "loss_pct": round((1 - len(values) / sent) * 100, 4),
        "payload_offered_kbit_s": round(sent * args.payload_bytes * 8 / args.hold / 1000, 3),
        "rtt": latency(values),
    }


async def release(active):
    for media in active:
        media.transport.close()
    if not active:
        return 0
    _, pending = await asyncio.wait([media.closed for media in active], timeout=5)
    active.clear()
    return len(pending)


async def check_recovery(server, entry):
    # Le quota peut rester occupé brièvement après la fermeture côté client.
    started = time.monotonic()
    refusals = Counter()
    for attempt in range(11):
        if attempt:
            await asyncio.sleep(1)
        media, code, duration = await allocate(server, entry, 0)
        if media:
            result = {
                "ok": True, "wait_ms": round((time.monotonic() - started) * 1000, 3),
                "allocation_ms": duration, "refusals": dict(refusals),
            }
            return result, await release([media])
        refusals[code] += 1
        if code not in REFUSALS:
            break
    return {"ok": False, "refusals": dict(refusals)}, 0


async def run(args):
    entries, uri = await asyncio.to_thread(credentials, args)
    if args.stages[-1] > len(entries) * args.per_user:
        raise ValueError(f"{len(entries)} comptes insuffisants à raison de {args.per_user} allocations par compte.")
    addresses = await asyncio.get_running_loop().getaddrinfo(
        uri.hostname, uri.port or 3478, family=socket.AF_INET, type=socket.SOCK_DGRAM,
    )
    servers = {result[4] for result in addresses}
    if len(servers) != 1:
        raise ValueError("Le domaine TURN de test doit désigner une seule adresse IPv4.")
    server = servers.pop()
    report = {
        "configuration": {"stages": args.stages, "hold_seconds": args.hold, "pps": args.pps,
                          "payload_bytes": args.payload_bytes, "credentials": len(entries),
                          "max_per_user_requested": args.per_user, "capacity_expected": args.expect_capacity,
                          "allocation_only": args.allocation_only, "allocations_per_second": args.allocations_per_second},
        "stages": [],
    }
    active = []
    try:
        requested = 0
        ports = set()
        for target in args.stages:
            results = await asyncio.gather(*[
                allocate(server, entries[slot % len(entries)], offset / args.allocations_per_second)
                for offset, slot in enumerate(range(requested, target))
            ])
            refused = Counter()
            durations = []
            invalid = 0
            for media, error, duration in results:
                if error:
                    refused[error] += 1
                    continue
                active.append(media)
                relay_ip, relay_port = media.address
                invalid += relay_ip != server[0] or relay_port not in RELAY_PORTS or relay_port in ports
                ports.add(relay_port)
                durations.append(duration)
            expected = min(target, args.expect_capacity)
            capacity_ok = len(active) == expected and set(refused) <= REFUSALS and not invalid
            if args.allocation_only:
                await asyncio.sleep(args.hold)
                media_stats = None
            else:
                media_stats = await measure_media(active, args)
            media_ok = (media_stats is None or
                        (media_stats["loss_pct"] < 1 and media_stats["rtt"]["p99_ms"] < 500))
            stage = {
                "requested": target, "new_requests": target - requested, "new_allocations": len(durations),
                "active": len(active), "unique_relay_ports": len(ports), "refusals": dict(refused),
                "invalid_relay_addresses": invalid, "allocation": latency(durations), "media": media_stats,
                "capacity_ok": capacity_ok, "media_ok": None if media_stats is None else media_ok,
            }
            report["stages"].append(stage)
            print(f"TURN {target} demandées, {len(active)} actives, refus {dict(refused)}", flush=True)
            requested = target
            if not capacity_ok or not media_ok:
                break
    finally:
        report["unconfirmed_local_closes"] = await release(active)

    report["recovery"], pending_close = await check_recovery(server, entries[0])
    report["unconfirmed_local_closes"] += pending_close
    report["passed"] = (len(report["stages"]) == len(args.stages) and
                        all(row["capacity_ok"] and row["media_ok"] is not False for row in report["stages"]) and
                        not report["unconfirmed_local_closes"] and report["recovery"]["ok"])
    args.summary_file.write_text(json.dumps(report, indent=2) + "\n")
    return 0 if report["passed"] else 1


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--fixtures-file", type=Path, help="Fichier des comptes Entra utilisé par k6")
    source.add_argument("--credentials-file", type=Path, help="Tableau de réponses turn-credentials temporaires")
    parser.add_argument("--app-url", help="Origine APP requise avec --fixtures-file")
    parser.add_argument("--summary-file", type=Path, required=True)
    parser.add_argument("--stages", default="2,10,25,50,75,100,105")
    parser.add_argument("--hold", type=int, default=15)
    parser.add_argument("--pps", type=int, default=50)
    parser.add_argument("--payload-bytes", type=int, default=160)
    parser.add_argument("--per-user", type=int, default=8)
    parser.add_argument("--expect-capacity", type=int, default=100)
    parser.add_argument("--allocations-per-second", type=int, default=5)
    parser.add_argument("--allocation-only", action="store_true")
    args = parser.parse_args()
    try:
        args.stages = [int(value) for value in args.stages.split(",")]
    except ValueError:
        parser.error("--stages doit contenir des entiers séparés par des virgules")
    if (args.fixtures_file and not args.app_url or len(args.stages) > 10 or
            not 1 <= args.stages[0] <= args.stages[-1] <= 110 or args.stages != sorted(set(args.stages)) or
            not 1 <= args.expect_capacity <= 100 or not 1 <= args.per_user <= 10 or
            not 5 <= args.hold <= 60 or not 1 <= args.pps <= 50 or not HEADER.size <= args.payload_bytes <= 1200 or
            not 1 <= args.allocations_per_second <= 5):
        parser.error("Origine APP manquante ou profil TURN hors des limites documentées.")
    return args


if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(run(arguments())))
    except (ValueError, KeyError, TypeError, OSError) as exc:
        sys.exit(f"Contrôle TURN interrompu ({type(exc).__name__}): {exc}")

#!/usr/bin/env python3
import asyncio
import json
import socket
import sys

from aioice import Connection
from aioice.turn import create_turn_endpoint


class ProbeProtocol(asyncio.DatagramProtocol):
    def __init__(self):
        self.closed = asyncio.get_running_loop().create_future()

    def connection_lost(self, _error):
        if not self.closed.done():
            self.closed.set_result(None)


async def probe_stun(server):
    connection = Connection(ice_controlling=True, stun_server=server, use_ipv6=False)
    try:
        await connection.gather_candidates()
        if not any(candidate.type == "srflx" for candidate in connection.local_candidates):
            raise ValueError("STUN n'a renvoyé aucune adresse publique")
        print("Réponse STUN confirmée")
    finally:
        await connection.close()


async def probe_relay(server, username, password, client_transport):
    async with asyncio.timeout(18):
        transport, protocol = await create_turn_endpoint(
            ProbeProtocol, server, username, password, lifetime=60, transport=client_transport,
        )
        try:
            relay_ip, relay_port = transport.get_extra_info("sockname")
            if relay_ip != server[0] or not 49160 <= relay_port <= 49259:
                raise ValueError(f"Adresse de relais inattendue : {relay_ip}:{relay_port}")
            print(f"Allocation TURN via {client_transport.upper()} confirmée sur {relay_ip}:{relay_port}")
        finally:
            transport.close()
            await asyncio.wait_for(protocol.closed, timeout=3)


async def probe(host, expected_ip, credentials):
    expected_uris = {f"stun:{host}:3478", *(f"turn:{host}:3478?transport={mode}" for mode in ("udp", "tcp"))}
    if set(credentials["uris"]) != expected_uris:
        raise ValueError("URI STUN/TURN différentes du domaine de déploiement")
    username, password = credentials["username"], credentials["credential"]
    if not username or not password:
        raise ValueError("Identifiants de test absents")

    loop = asyncio.get_running_loop()
    async with asyncio.timeout(8):
        addresses = await loop.getaddrinfo(host, 3478, family=socket.AF_INET, type=socket.SOCK_DGRAM)
    if {address[4][0] for address in addresses} != {expected_ip}:
        raise ValueError(f"{host} ne résout pas exclusivement vers l'IP TURN attendue {expected_ip}")

    server = (expected_ip, 3478)
    await probe_stun(server)
    for mode in ("udp", "tcp"):
        await probe_relay(server, username, password, mode)


if __name__ == "__main__":
    try:
        host, expected_ip = sys.argv[1:]
        asyncio.run(probe(host, expected_ip, json.load(sys.stdin)))
    except Exception as error:
        sys.exit(f"Contrôle TURN : {str(error) or type(error).__name__}")

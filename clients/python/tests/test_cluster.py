"""The client and a real cluster, whose servers are killed, frozen and exchanged."""

from __future__ import annotations

import os
import random
import signal
import time
import unittest
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from unittest import mock

import tiger_blood as tb
from tiger_blood import Account, Client, Transfer, TransferStatus

from .real import Cluster, a_cluster, run

ACCOUNTS = [Account(id=1, ledger=840, code=1), Account(id=2, ledger=840, code=2)]


def deposit(amount: int) -> Transfer:
    return Transfer(id=tb.id(), debit_account_id=1, credit_account_id=2, amount=amount, ledger=840, code=1)


def look(address: str) -> tb.Stats | None:
    with Client(address, timeout=1) as client:
        try:
            return client.stats()
        except tb.LedgerError:
            return None


def leader(cluster: Cluster) -> int:
    for _ in range(300):
        for i, server in enumerate(cluster.running):
            if server and (stats := look(cluster.addresses[i])) and stats.role == "leader":
                return i
        time.sleep(0.05)
    raise AssertionError("nobody leads")


class RealCluster(unittest.TestCase):
    def pay_while(self, client: Client, disturb: Callable[[], None]) -> None:
        """Every payment must arrive once, whatever `disturb` does to the cluster."""
        before = client.stats().transfers
        paying = True

        def payer(_: int) -> int:
            paid = 0
            while paying:
                batch = [deposit(1) for _ in range(random.randint(1, 200))]
                for result in client.create_transfers(batch):
                    self.assertIn(result.status, (TransferStatus.CREATED, TransferStatus.EXISTS))
                paid += len(batch)
            return paid

        with ThreadPoolExecutor(8) as pool:
            paid = pool.map(payer, range(8))
            try:
                disturb()
            finally:
                paying = False
            total = before + sum(paid)
        self.assertGreater(total, before + 1000)
        self.assertEqual(client.lookup_accounts([2])[0].credits_posted, total)
        self.assertEqual(client.stats().transfers, total)

    def test_whichever_server_is_asked_first(self) -> None:
        with a_cluster() as cluster:
            for first in range(3):
                addresses = cluster.addresses[first:] + cluster.addresses[:first]
                with Client(addresses if first else ",".join(addresses)) as client:
                    client.create_accounts(ACCOUNTS)
                    self.assertEqual(client.create_transfers([deposit(10)])[0].status, TransferStatus.CREATED)
                    self.assertEqual(client.lookup_accounts([2])[0].credits_posted, 10 * (first + 1))
                    self.assertEqual([s.address for s in client.servers()], cluster.addresses)

    def test_no_payment_is_lost_while_leaders_are_killed_and_frozen(self) -> None:
        def disturb() -> None:
            for round in range(5):
                time.sleep(random.uniform(0.2, 0.6))
                i = leader(cluster)
                if round % 2:
                    # It keeps its connections and says nothing.
                    server = cluster.running[i]
                    assert server
                    os.kill(server.process.pid, signal.SIGSTOP)
                    time.sleep(1.5)
                    os.kill(server.process.pid, signal.SIGCONT)
                else:
                    cluster.stop(i)
                    time.sleep(random.uniform(0, 0.6))
                    cluster.start(i)

        with a_cluster() as cluster, mock.patch("tiger_blood._link.PATIENCE", 0.5), Client(cluster.addresses) as client:
            client.create_accounts(ACCOUNTS)
            self.pay_while(client, disturb)

    def test_every_server_is_exchanged(self) -> None:
        def disturb() -> None:
            for old in range(3):
                new = cluster.add()
                for _ in range(400):
                    if any(s.server == new and s.voter for s in client.servers()):
                        break
                    time.sleep(0.05)
                # The client knows only the new servers from here on because it asked.
                left = client.remove_server(old)
                self.assertEqual([s.server for s in left], list(range(old + 1, old + 4)))
                time.sleep(0.3)
                cluster.stop(old)

        with a_cluster() as cluster, mock.patch("tiger_blood._link.LEARN", 0.1), Client(cluster.addresses) as client:
            client.create_accounts(ACCOUNTS)
            self.pay_while(client, disturb)
            with self.assertRaises(tb.LedgerError) as caught:
                client.add_server(cluster.addresses[3])
            self.assertEqual(caught.exception.status, "NotPossible")
            # Nobody is left of those that it was told of at first.
            i = leader(cluster)
            cluster.stop(i)
            self.assertEqual(client.create_transfers([deposit(1)])[0].status, TransferStatus.CREATED)
            address = f"127.0.0.1:{9}"
            number, servers = client.add_server(address)
            self.assertEqual((number, [s.server for s in servers], servers[-1].voter), (6, [3, 4, 5, 6], False))
            self.assertIn(address, run("status", ",".join(a for a, r in zip(cluster.addresses, cluster.running) if r)))


if __name__ == "__main__":
    unittest.main()

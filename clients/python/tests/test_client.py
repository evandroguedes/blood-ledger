"""The client and a real server, which is killed now and then."""

from __future__ import annotations

import asyncio
import os
import random
import re
import signal
import subprocess
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import tiger_blood as tb
from tiger_blood import Account, AccountFlags, AccountStatus, Client, Transfer, TransferFlags, TransferStatus

from .real import MAIN, PROGRAM, one_server, serve

CREATED = TransferStatus.CREATED
ACCOUNTS = [
    Account(id=1, ledger=840, code=1),
    Account(id=2, ledger=840, code=2, flags=AccountFlags.DEBITS_MUST_NOT_EXCEED_CREDITS | AccountFlags.HISTORY, user_data_64=77),
]


def deposit(amount: int, **more: int) -> Transfer:
    return Transfer(id=tb.id(), debit_account_id=1, credit_account_id=2, amount=amount, ledger=840, code=1, **more)


class RealServer(unittest.TestCase):
    def test_money_moves_is_held_posted_and_listed(self) -> None:
        with one_server() as server, Client(server.address) as client:
            self.assertEqual([r.status for r in client.create_accounts(ACCOUNTS)], [AccountStatus.CREATED] * 2)
            self.assertEqual([r.status for r in client.create_accounts(ACCOUNTS)], [AccountStatus.EXISTS] * 2)
            paid = deposit(5000)
            [created] = client.create_transfers([paid])
            self.assertEqual(created.status, CREATED)
            [again] = client.create_transfers([paid])
            self.assertEqual((again.status, again.timestamp), (TransferStatus.EXISTS, created.timestamp))

            hold = Transfer(
                id=tb.id(),
                debit_account_id=2,
                credit_account_id=1,
                amount=1500,
                ledger=840,
                code=2,
                timeout=60,
                flags=TransferFlags.PENDING,
            )
            results = client.create_transfers([hold, replace(hold, id=tb.id(), amount=4000)])
            self.assertEqual([r.status for r in results], [CREATED, TransferStatus.EXCEEDS_CREDITS])
            self.assertEqual(client.pending_statuses([hold.id, paid.id, 9]), [tb.PendingStatus.PENDING, tb.PendingStatus.NONE, None])
            post = Transfer(id=tb.id(), pending_id=hold.id, amount=tb.POST_ALL, flags=TransferFlags.POST_PENDING)
            self.assertEqual(client.create_transfers([post])[0].status, CREATED)
            self.assertEqual(client.pending_statuses([hold.id]), [tb.PendingStatus.POSTED])

            bank, alice = client.lookup_accounts([1, 99, 2])
            self.assertEqual(bank.debits_posted - bank.credits_posted, 3500)
            self.assertEqual(alice.credits_posted - alice.debits_posted, 3500)
            self.assertEqual((alice.debits_pending, alice.user_data_64, alice.flags), (0, 77, ACCOUNTS[1].flags))
            self.assertEqual([a.id for a in client.list_accounts(limit=1, skip=1)], [2])

            last, before = client.account_transfers(2, limit=2)
            self.assertEqual([last.id, before.id], [post.id, hold.id])
            self.assertEqual([t.id for t in client.account_transfers(2, before=before.timestamp)], [paid.id])
            # All fields come back as they were sent.
            self.assertEqual(client.lookup_transfers([hold.id]), [replace(hold, timestamp=before.timestamp)])
            stats = client.stats()
            self.assertEqual((stats.transfers, stats.accounts, stats.role, stats.leader, stats.servers), (3, 2, "leader", 0, 1))

    def test_large_numbers_survive(self) -> None:
        with one_server() as server, Client(server.address) as client:
            big = (1 << 127) + (1 << 64) + 5
            accounts = [
                Account(id=big + i, ledger=2**32 - 1, code=2**16 - 1, user_data_128=big, user_data_64=2**64 - 1, user_data_32=2**32 - 1)
                for i in range(2)
            ]
            self.assertEqual([r.status for r in client.create_accounts(accounts)], [AccountStatus.CREATED] * 2)
            transfer = Transfer(
                id=big, debit_account_id=big, credit_account_id=big + 1, amount=big, ledger=2**32 - 1, code=2**16 - 1,
                user_data_128=big + 2, user_data_64=2**64 - 2, user_data_32=2**32 - 2,
            )  # fmt: skip
            self.assertEqual(client.create_transfers([transfer])[0].status, CREATED)
            [found] = client.query_transfers(user_data_128=big + 2)
            self.assertEqual(found, replace(transfer, timestamp=found.timestamp))
            [first, second] = client.lookup_accounts([big, big + 1])
            self.assertEqual(first, replace(accounts[0], debits_posted=big, timestamp=first.timestamp))
            self.assertEqual(second, replace(accounts[1], credits_posted=big, timestamp=second.timestamp))

    def test_past_balances_queries_and_changes(self) -> None:
        with one_server() as server, Client(server.address) as client:
            client.create_accounts(ACCOUNTS)
            made = []
            for i, amount in enumerate([500, 70, 3]):
                transfer = deposit(amount, user_data_128=9, user_data_32=i)
                made.append(replace(transfer, timestamp=client.create_transfers([transfer])[0].timestamp))
            balances = client.account_balances(2)
            times = [t.timestamp for t in made]
            self.assertEqual([(b.timestamp, b.credits_posted) for b in balances], list(zip(times, [500, 570, 573])))
            self.assertEqual(client.account_balances(2, timestamp_max=times[2] - 1, limit=1, reversed=True), [balances[1]])
            self.assertEqual(client.account_balances(1), [])

            self.assertEqual(client.query_transfers(user_data_128=9), made)
            self.assertEqual(client.query_transfers(user_data_128=9, user_data_32=2, code=1), [made[2]])
            self.assertEqual(client.query_transfers(ledger=840, limit=2, reversed=True), [made[2], made[1]])
            self.assertEqual(client.query_transfers(ledger=840, limit=0), [])
            hour_ago = datetime.now(timezone.utc) - timedelta(hours=1)
            self.assertEqual(client.query_transfers(timestamp_max=hour_ago), [])
            self.assertEqual(len(client.query_transfers(timestamp_min=hour_ago)), 3)
            self.assertEqual([a.id for a in client.query_accounts(user_data_64=77)], [2])

            changes = client.changes()
            self.assertEqual([(c.kind, c.transfer) for c in changes], [(tb.ChangeKind.SINGLE_PHASE, t) for t in made])
            self.assertEqual([c.timestamp for c in changes], times)
            self.assertEqual(changes[1].credit_account.balance, balances[1])
            self.assertEqual(changes[1].credit_account.user_data_64, 77)
            self.assertIsNone(changes[1].debit_account.balance)
            self.assertEqual(client.changes(after=times[0], limit=1), [changes[1]])
            self.assertEqual(client.changes(after=times[2]), [])

    def test_a_query_for_more_than_one_answer_holds_gets_it_all(self) -> None:
        with one_server() as server, Client(server.address) as client:
            client.create_accounts(ACCOUNTS)
            for _ in range(3):
                client.create_transfers([deposit(1, user_data_32=5) for _ in range(tb.MAX_BATCH)])
            for reversed in (False, True):
                found = client.query_transfers(user_data_32=5, limit=1_000_000, reversed=reversed)
                self.assertEqual((len(found), len({t.id for t in found})), (24570, 24570))
                self.assertEqual(len(client.query_transfers(user_data_32=5, limit=9000, reversed=reversed)), 9000)
                balances = client.account_balances(2, limit=1_000_000, reversed=reversed)
                self.assertEqual((len(balances), balances[0 if reversed else -1].credits_posted), (24570, 24570))
            last = 0
            for count, change in enumerate(client.follow_changes(interval=0.005), 1):
                self.assertGreater(change.timestamp, last)
                last = change.timestamp
                if count == 24570:
                    client.create_transfers([deposit(7)])
                if count == 24571:
                    self.assertEqual(change.transfer.amount, 7)
                    break

    def test_following_ends_when_the_client_is_closed(self) -> None:
        with one_server() as server, Client(server.address) as client:
            client.create_accounts(ACCOUNTS)
            client.create_transfers([deposit(1)])
            started = time.monotonic()
            for _ in client.follow_changes(interval=30):
                threading.Timer(0.05, client.close).start()
            self.assertLess(time.monotonic() - started, 5)

    def test_importing(self) -> None:
        with one_server() as server, Client(server.address) as client:

            def day(n: int) -> datetime:
                return datetime(2020, 1, n, tzinfo=timezone(timedelta(hours=1)))

            accounts = [replace(a, flags=a.flags | AccountFlags.IMPORTED, timestamp=day(i + 1)) for i, a in enumerate(ACCOUNTS)]
            self.assertEqual([r.status for r in client.create_accounts(accounts)], [AccountStatus.CREATED] * 2)
            old = [replace(deposit(n), flags=TransferFlags.IMPORTED, timestamp=day(n)) for n in (3, 4)]
            results = client.create_transfers([old[0], replace(old[1], timestamp=day(3)), deposit(1)])
            wanted = [CREATED, TransferStatus.IMPORTED_EVENT_TIMESTAMP_MUST_NOT_REGRESS, TransferStatus.IMPORTED_EVENT_EXPECTED]
            self.assertEqual([r.status for r in results], wanted)
            [first] = client.query_transfers(timestamp_max=day(3))
            self.assertEqual(first.timestamp, (1577836800 + 2 * 86400 - 3600) * 10**9)

    def test_calls_from_many_threads_share_batches(self) -> None:
        with one_server() as server, Client(server.address) as client, ThreadPoolExecutor(50) as pool:
            client.create_accounts(ACCOUNTS)
            before = client.stats()
            results = list(pool.map(lambda _: client.create_transfers([deposit(1)])[0].status, range(3000)))
            self.assertEqual(set(results), {CREATED})
            after = client.stats()
            self.assertEqual(after.transfers, 3000)
            self.assertLess(after.batches - before.batches, 1500)

    def test_asyncio(self) -> None:
        async def main(address: str) -> None:
            async with tb.AsyncClient(address) as client:
                await client.create_accounts(ACCOUNTS)
                results = await asyncio.gather(*(client.create_transfers([deposit(1, user_data_32=4)]) for _ in range(2000)))
                self.assertEqual({r.status for [r] in results}, {CREATED})
                self.assertEqual((await client.stats()).transfers, 2000)
                self.assertEqual(len(await client.query_transfers(user_data_32=4, limit=5000)), 2000)
                self.assertEqual(len(await client.query_accounts(user_data_64=77)), 1)
                self.assertEqual((await client.account_balances(2, limit=1, reversed=True))[0].credits_posted, 2000)
                self.assertEqual(len(await client.account_transfers(2, limit=3)), 3)
                self.assertEqual(len(await client.list_accounts()), 2)
                [[transfer]] = [await client.lookup_transfers([(await client.changes(limit=1))[0].transfer.id])]
                self.assertEqual(await client.pending_statuses([transfer.id]), [tb.PendingStatus.NONE])
                [alice] = await client.lookup_accounts([2])
                self.assertEqual(alice.credits_posted, 2000)
                count = 0
                async for _ in client.follow_changes(interval=0.005):
                    count += 1
                    if count == 2000:
                        await client.create_transfers([deposit(7)])
                    if count == 2001:
                        break
                # Giving up on one call leaves the others alone.
                given_up = asyncio.ensure_future(client.stats())
                other = asyncio.ensure_future(client.stats())
                await asyncio.sleep(0)
                given_up.cancel()
                self.assertEqual((await other).transfers, 2001)
                self.assertEqual((await client.stats()).transfers, 2001)

        with one_server() as server:
            asyncio.run(main(server.address))

    def test_payments_go_through_exactly_once_while_the_server_is_killed(self) -> None:
        with one_server() as first, Client(first.address) as client:
            directory = first.directory
            client.create_accounts(ACCOUNTS)
            paying = True

            def payer(_: int) -> int:
                paid = 0
                while paying:
                    batch = [deposit(1) for _ in range(random.randint(1, 200))]
                    for result in client.create_transfers(batch):
                        self.assertIn(result.status, (CREATED, TransferStatus.EXISTS))
                    paid += len(batch)
                return paid

            server = first
            with ThreadPoolExecutor(8) as pool:
                paid = pool.map(payer, range(8))
                try:
                    for _ in range(6):
                        time.sleep(random.uniform(0.1, 0.4))
                        server.stop()
                        server = serve(directory, first.port)
                        self.addCleanup(server.stop)
                finally:
                    paying = False
                total = sum(paid)
            self.assertGreater(total, 1000)
            self.assertEqual(client.lookup_accounts([2])[0].credits_posted, total)
            self.assertEqual(client.stats().transfers, total)
            self.assertEqual(server.stop(signal.SIGTERM), 0)
            subprocess.run([PROGRAM, "audit", directory], check=True, stdout=subprocess.DEVNULL)

    @unittest.skipUnless(hasattr(os, "fork"), "needs fork")
    def test_after_a_fork(self) -> None:
        with one_server() as server, Client(server.address) as client:
            client.stats()
            tb.id()
            read, write = os.pipe()
            child = os.fork()
            if child == 0:
                said = "nothing"
                try:
                    client.stats()
                except RuntimeError:
                    said = str(tb.id())
                os.write(write, said.encode())
                os._exit(0)
            mine = tb.id()
            os.waitpid(child, 0)
            other = int(os.read(read, 100))
            os.close(read)
            os.close(write)
            self.assertGreater(abs(mine - other), 1000)
            self.assertEqual(client.stats().accounts, 0)


class Names(unittest.TestCase):
    def test_the_statuses_are_those_of_the_other_clients(self) -> None:
        source = (MAIN / "clients/node/index.js").read_text()
        for table, statuses in (("ACCOUNT_STATUS", AccountStatus), ("TRANSFER_STATUS", TransferStatus)):
            body = source.split(f"const {table} = {{")[1].split("\n}")[0]
            theirs = {int(number, 0): name.lower() for number, name in re.findall(r"(\w+): '(\w+)'", body)}
            ours = {s.value: s.name.replace("_", "").lower() for s in statuses if s.name != "UNKNOWN"}
            self.assertEqual(ours, theirs)
            self.assertEqual(statuses(12345).name, "UNKNOWN")

    def test_new_ids_grow(self) -> None:
        ids = [tb.id() for _ in range(1000)]
        self.assertEqual(ids, sorted(set(ids)))
        self.assertLess(ids[-1], 1 << 128)

    def test_wrong_values_are_refused(self) -> None:
        with Client() as client:
            for wrong in (-1, 1 << 128):
                with self.assertRaises(ValueError):
                    client.create_transfers([Transfer(id=wrong)])
            with self.assertRaises(ValueError):
                client.create_transfers([Transfer(id=1, ledger=1 << 32)])
            with self.assertRaises(ValueError):
                client.lookup_accounts(range(tb.MAX_BATCH + 1))
            with self.assertRaises(TypeError):
                client.create_transfers([Transfer(id=1, amount=10.5)])  # type: ignore[arg-type]
            with self.assertRaisesRegex(ValueError, "time zone"):
                client.changes(after=datetime(2020, 1, 1))
        for wrong_address in ("nowhere", "host:", ":1", "host:70000", ""):
            with self.assertRaises(ValueError):
                Client(wrong_address)
        with self.assertRaises(ValueError):
            Client([])


if __name__ == "__main__":
    unittest.main()

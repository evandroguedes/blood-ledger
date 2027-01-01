"""The client and servers that behave badly, which the test plays itself."""

from __future__ import annotations

import socket
import struct
import threading
import time
import unittest
from collections.abc import Callable
from unittest import mock
from zlib import crc32

from tiger_blood import Client, LedgerError

STATS, LOOKUP, SERVERS = 8, 3, 9
TOTALS = struct.pack("<16Q", 7, *[0] * 8, 3, 1, 2, 1, 0, 0, 0)


def answer(number: int, operation: int = STATS, body: bytes = TOTALS, status: int = 0) -> bytes:
    head = struct.pack("<4sHHQI", b"BLG1", operation, status, number, len(body))
    return head + struct.pack("<I", crc32(head + body)) + body


def servers(*addresses: str) -> bytes:
    return bytes(24) + b"".join(struct.pack("<4Q96s", i, 1, 9, len(a), a.encode()) for i, a in enumerate(addresses))


class Connection:
    def __init__(self, sock: socket.socket):
        self.sock = sock
        self.stream = sock.makefile("rb")

    def request(self) -> tuple[int, int]:
        """The next request's id and operation. Raises when the client hangs up."""
        head = self.stream.read(24)
        if len(head) < 24:
            raise EOFError
        magic, operation, status, number, length, crc = struct.unpack("<4sHHQII", head)
        body = self.stream.read(length)
        assert (magic, status, crc) == (b"BLG1", 0, crc32(head[:20] + body))
        return number, operation

    def send(self, data: bytes) -> None:
        self.sock.sendall(data)


class Fake:
    """Runs one of `scripts` for each connection, in turn, and the last one for all others."""

    def __init__(self, test: unittest.TestCase, *scripts: Callable[[Connection], None]):
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.address = "127.0.0.1:%d" % self.listener.getsockname()[1]
        self.scripts = scripts
        self.connections = 0
        self.failures: list[BaseException] = []
        threading.Thread(target=self._accept, daemon=True).start()
        test.addCleanup(lambda: test.assertEqual(self.failures, []))
        test.addCleanup(self.stop)

    def stop(self) -> None:
        try:
            self.listener.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.listener.close()

    def _accept(self) -> None:
        while True:
            try:
                sock, _ = self.listener.accept()
            except OSError:
                return
            script = self.scripts[min(self.connections, len(self.scripts) - 1)]
            self.connections += 1
            threading.Thread(target=self._play, args=(script, sock), daemon=True).start()

    def _play(self, script: Callable[[Connection], None], sock: socket.socket) -> None:
        connection = Connection(sock)
        try:
            script(connection)
        except (EOFError, OSError):
            pass
        except BaseException as failure:
            self.failures.append(failure)
        finally:
            connection.stream.close()
            sock.close()


def good(connection: Connection) -> None:
    while True:
        number, operation = connection.request()
        connection.send(answer(number, operation))


def silent(connection: Connection) -> None:
    while True:
        connection.request()


def points_to(address: str) -> Callable[[Connection], None]:
    def script(connection: Connection) -> None:
        while True:
            number, operation = connection.request()
            connection.send(answer(number, operation, address.encode(), status=7))

    return script


class Wire(unittest.TestCase):
    def client(self, *fakes: Fake, timeout: float = 10) -> Client:
        client = Client([fake.address for fake in fakes], timeout=timeout)
        self.addCleanup(client.close)
        return client

    def fails(self, status: str, call: Callable[[], object]) -> None:
        with self.assertRaises(LedgerError) as caught:
            call()
        self.assertEqual(caught.exception.status, status)

    def test_answers_arrive_in_any_pieces_and_order(self) -> None:
        def script(connection: Connection) -> None:
            numbers = [connection.request()[0] for _ in range(20)]
            data = b"".join(answer(number, body=struct.pack("<Q", number) + TOTALS[8:]) for number in reversed(numbers))
            for at in range(0, len(data), 37):
                connection.send(data[at : at + 37])
                time.sleep(0.0001)
            good(connection)

        client = self.client(Fake(self, script))
        got: list[int] = []
        threads = [threading.Thread(target=lambda: got.append(client.stats().accounts)) for _ in range(20)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(sorted(got), list(range(1, 21)))

    def test_what_was_not_answered_is_asked_again(self) -> None:
        asked: list[list[int]] = []

        def breaks(how: Callable[[int], bytes], stays: bool = False) -> Callable[[Connection], None]:
            def script(connection: Connection) -> None:
                number, _ = connection.request()
                asked.append([number])
                connection.send(how(number))
                if stays:
                    silent(connection)  # so it is the client that must hang up

            return script

        damaged = bytearray(answer(1))
        damaged[40] ^= 1
        huge = answer(1)[:16] + b"\xff" * 8
        fake = Fake(
            self,
            breaks(lambda _: b""),
            breaks(lambda n: answer(n)[:50]),
            breaks(lambda _: bytes(damaged), stays=True),
            breaks(lambda _: huge, stays=True),
            breaks(lambda n: b"HTTP/1.1 400 Bad Request\r\n\r\n"),
            good,
        )
        self.assertEqual(self.client(fake).stats().accounts, 7)
        self.assertEqual(asked, [[1]] * 5)

    def test_failures_have_a_name(self) -> None:
        def script(connection: Connection) -> None:
            connection.send(answer(connection.request()[0], body=b"", status=5))
            connection.send(answer(connection.request()[0], body=b"", status=99))
            connection.request()
            connection.send(answer(0, 0, b"", status=3))

        fake = Fake(self, script, good)
        client = self.client(fake)
        self.fails("DiskFailed", client.stats)
        self.fails("Unknown", client.stats)
        self.fails("TooManyClients", client.stats)
        self.assertEqual(client.stats().accounts, 7)

    def test_no_answer(self) -> None:
        fake = Fake(self, silent, good)
        client = self.client(fake, timeout=0.2)
        self.fails("NoAnswer", client.stats)
        # The server may be gone without a word, so the next call does not trust this connection.
        self.assertEqual(client.stats().accounts, 7)
        self.assertEqual(fake.connections, 2)

    def test_closing_ends_the_calls_that_wait(self) -> None:
        client = self.client(Fake(self, silent))
        threading.Timer(0.1, client.close).start()
        self.fails("Closed", client.stats)
        self.fails("Closed", client.stats)
        client.close()

    def test_nobody_listens_at_first(self) -> None:
        fake = Fake(self, good)
        fake.stop()
        client = self.client(fake, timeout=0.3)
        self.fails("NoAnswer", client.stats)

    def test_the_leader_is_followed(self) -> None:
        leader = Fake(self, good)  # which the client was not told of
        lost = Fake(self, points_to(""))
        follower = Fake(self, points_to(leader.address))
        client = self.client(lost, follower)
        self.assertEqual(client.stats().accounts, 7)
        self.assertEqual(client.stats().accounts, 7)
        self.assertEqual((lost.connections, follower.connections, leader.connections), (1, 1, 1))

    def test_a_silent_server_does_not_keep_a_cluster_waiting(self) -> None:
        with mock.patch("tiger_blood._link.PATIENCE", 0.2):

            def falls_silent(connection: Connection) -> None:
                connection.send(answer(*connection.request()))
                # After its first answer, the client asks which servers there are.
                connection.send(answer(*connection.request(), servers()))
                connection.send(answer(*connection.request()))
                silent(connection)

            second, third = Fake(self, falls_silent), Fake(self, good)
            client = self.client(Fake(self, silent), second, third)
            self.assertEqual(client.stats().accounts, 7)
            # One that is asked nothing for long is not a silent one.
            time.sleep(0.4)
            self.assertEqual(client.stats().accounts, 7)
            self.assertEqual((second.connections, third.connections), (1, 0))
            time.sleep(0.4)
            self.assertEqual(client.stats().accounts, 7)
            self.assertEqual((second.connections, third.connections), (1, 1))

    def test_all_that_waits_goes_out_in_order(self) -> None:
        orders: list[list[int]] = []

        def script(answers: bool) -> Callable[[Connection], None]:
            def play(connection: Connection) -> None:
                time.sleep(0.6)  # until the network can't take more
                orders.append([connection.request()[0] for _ in range(81)])
                if answers:
                    for number in orders[-1]:
                        connection.send(answer(number, LOOKUP, b""))
                    silent(connection)

            return play

        fake = Fake(self, script(False), script(True))
        fake.listener.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1 << 16)
        client = self.client(fake)
        asking = [threading.Thread(target=client.lookup_accounts, args=([1] * 8190,)) for _ in range(81)]
        for thread in asking[:80]:
            thread.start()
        time.sleep(0.2)
        asking[80].start()
        for thread in asking:
            thread.join()
        self.assertEqual(orders, [list(range(1, 82))] * 2)

    def test_an_idle_client_does_not_connect_again(self) -> None:
        def script(connection: Connection) -> None:
            connection.send(answer(*connection.request()))
            connection.request()  # which servers there are, and that gets no answer

        fake, other = Fake(self, script), Fake(self, good)
        client = self.client(fake, other)
        self.assertEqual(client.stats().accounts, 7)
        time.sleep(0.2)
        self.assertEqual((fake.connections, other.connections), (1, 0))

    def test_new_servers_are_learned(self) -> None:
        new = Fake(self, good)

        def tells(connection: Connection) -> None:
            while True:
                number, operation = connection.request()
                connection.send(answer(number, operation, servers(new.address) if operation == SERVERS else TOTALS))
                if operation == SERVERS:
                    old.stop()
                    return

        old = Fake(self, tells)
        gone = Fake(self, good)
        gone.stop()
        client = self.client(old, gone)
        for _ in range(3):
            self.assertEqual(client.stats().accounts, 7)
            time.sleep(0.05)
        self.assertEqual(new.connections, 1)


if __name__ == "__main__":
    unittest.main()

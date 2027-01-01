"""The connection to the server, or to whichever server of a cluster leads.

One thread does all the sending and receiving. Calls from any thread hand it their requests and
get a `Future`, so they overlap on one connection, and the server puts them into one batch.
"""

from __future__ import annotations

import os
import selectors
import socket
import struct
import threading
import time
from collections.abc import Sequence
from concurrent.futures import Future, InvalidStateError
from dataclasses import dataclass, field
from zlib import crc32

from ._records import read_servers

_HEADER = struct.Struct("<4sHHQI")
_CRC = struct.Struct("<I")
_MAGIC = b"BLG1"
_HEADER_SIZE = 24
# More than any answer has. A longer one is damaged.
_MAX_BODY = 1 << 21

_STATUSES = ["Ok", "BadFrame", "BadRequest", "TooManyClients", "Full", "DiskFailed", "Damaged", "NotLeader", "NotPossible"]
_SERVERS = 9

# How long a client of a cluster waits for one server before it tries another, in seconds.
PATIENCE = 5.0
# How often it asks the cluster, while it works with it, which servers there are now, in seconds.
LEARN = 10.0


class LedgerError(Exception):
    """The request failed. `status` is `NoAnswer`, `Closed`, `BadAnswer`, or what the server said."""

    def __init__(self, status: str, message: str | None = None):
        super().__init__(message or status)
        self.status = status


@dataclass(frozen=True, slots=True)
class _Address:
    host: str
    port: int
    text: str = field(compare=False)


def _parse_address(text: str) -> _Address:
    one = text.strip()
    host, colon, port = one.rpartition(":")
    if not (host and colon and port.isascii() and port.isdigit() and int(port) < 65536):
        raise ValueError(f"not an address: {one!r}")
    return _Address(host.removeprefix("[").removesuffix("]"), int(port), one)


@dataclass(slots=True)
class _Request:
    frame: bytes
    future: Future[bytes]
    asked: float


class Link:
    def __init__(self, address: str | Sequence[str], timeout: float):
        texts = address.split(",") if isinstance(address, str) else address
        self._servers = [_parse_address(text) for text in texts]
        if not self._servers:
            raise ValueError("no address")
        # The servers that it was told of at first, and when it last asked which there are now.
        self._given = list(self._servers)
        self._learned = float("-inf")
        self._learning = 0
        self._current = 0
        self.timeout = timeout
        self.closing = threading.Event()

        # The lock guards what follows.
        self._lock = threading.Lock()
        self._work = threading.Condition(self._lock)
        self._last_id = 0
        # Requests without an answer, by id, in the order they were made.
        self._waiting: dict[int, _Request] = {}
        # Frames for the connection that is open, if there is one.
        self._outbox: list[bytes] = []
        self._wake: socket.socket | None = None
        self._woken = False
        # When the server last said something, and since when it keeps the client waiting.
        self._heard = float("-inf")
        self._quiet = 0.0
        self._hang_up = False
        self._thread: threading.Thread | None = None
        self._process = 0
        self._pause = 0.01

    # --- For the threads that call ---

    def ask(self, operation: int, body: bytes) -> tuple[int, Future[bytes]]:
        if self._thread is not None and self._process != os.getpid():
            raise RuntimeError("this client was used before the process forked: make a new one in each process")
        with self._lock:
            if self.closing.is_set():
                raise LedgerError("Closed", "the client was closed")
            number, future = self._send(operation, body)
            if self._thread is None:
                self._process = os.getpid()
                self._thread = threading.Thread(target=self._run, name="tiger-blood", daemon=True)
                self._thread.start()
            return number, future

    def forget(self, number: int, expired: bool = False) -> None:
        """Nobody waits for this answer any more."""
        with self._lock:
            request = self._waiting.pop(number, None)
            # A server that said nothing all this time may be gone without a word.
            if request and expired and self._heard < request.asked:
                self._hang_up = True
                self._signal()

    def no_answer(self) -> LedgerError:
        servers = ", ".join(server.text for server in self._servers)
        return LedgerError("NoAnswer", f"no answer from {servers}; ask again to find out what happened")

    def close(self) -> None:
        with self._lock:
            self.closing.set()
            self._signal()
            self._work.notify_all()
        self._fail_all(LedgerError("Closed", "the client was closed"))

    def _send(self, operation: int, body: bytes) -> tuple[int, Future[bytes]]:
        """With the lock held."""
        self._last_id += 1
        number = self._last_id
        head = _HEADER.pack(_MAGIC, operation, 0, number, len(body))
        frame = b"".join((head, _CRC.pack(crc32(body, crc32(head))), body))
        now = time.monotonic()
        if not self._waiting:
            self._quiet = now  # nobody was listening for anything until now
        future: Future[bytes] = Future()
        self._waiting[number] = _Request(frame, future, now)
        if self._wake is not None:
            self._outbox.append(frame)
            self._signal()
        else:
            self._work.notify_all()
        return number, future

    def _signal(self) -> None:
        """With the lock held: gets the thread's attention while it waits for the network."""
        if self._wake is not None and not self._woken:
            self._woken = True
            self._wake.send(b"!")

    def _fail_all(self, error: LedgerError) -> None:
        with self._lock:
            failed = list(self._waiting.values())
            self._waiting.clear()
        for request in failed:
            _settle(request.future, error)

    # --- The thread ---

    def _run(self) -> None:
        while True:
            with self._lock:
                while not self._waiting and not self.closing.is_set():
                    self._work.wait()
                if self.closing.is_set():
                    return
            chosen = False
            server = self._servers[self._current]
            try:
                patience = PATIENCE if len(self._servers) > 1 else self.timeout
                connection = socket.create_connection((server.host, server.port), patience)
            except (OSError, UnicodeError):
                pass
            else:
                with connection:
                    chosen = self._talk(connection)
            with self._lock:
                idle = not self._waiting
            # When one server says who leads, there is no reason to wait.
            if chosen or idle:
                continue
            # Another server may answer, or know who leads.
            self._current = (self._current + 1) % len(self._servers)
            self.closing.wait(self._pause)
            # A cluster needs a moment to elect a leader, not longer.
            self._pause = min(self._pause * 2, 0.2 if len(self._servers) > 1 else 1.0)

    def _talk(self, connection: socket.socket) -> bool:
        """Asks and listens until the connection ends. Whether the next one goes to a server that was just chosen."""
        connection.setblocking(False)
        connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        ear, wake = socket.socketpair()
        with ear, wake, selectors.DefaultSelector() as selector:
            with self._lock:
                # Whatever has no answer yet goes (again), in the same order. Ids make that harmless.
                self._outbox = [request.frame for request in self._waiting.values()]
                self._quiet = time.monotonic()
                self._hang_up = False
                self._woken = False
                self._wake = wake
            try:
                selector.register(ear, selectors.EVENT_READ)
                selector.register(connection, selectors.EVENT_READ)
                return self._exchange(connection, ear, selector)
            except OSError:
                return False
            finally:
                with self._lock:
                    self._wake = None
                    self._outbox = []
                    # It was only to be sure. The next server will be asked again.
                    self._waiting.pop(self._learning, None)

    def _exchange(self, connection: socket.socket, ear: socket.socket, selector: selectors.BaseSelector) -> bool:
        received = bytearray()
        to_send = memoryview(b"")
        listening = selectors.EVENT_READ
        while True:
            with self._lock:
                if self.closing.is_set() or self._hang_up:
                    return False
                if self._outbox and not to_send:
                    to_send = memoryview(b"".join(self._outbox))
                    self._outbox = []
                left = None
                # With other servers to turn to, none gets to keep the client waiting for long.
                if len(self._servers) > 1 and self._waiting:
                    left = self._quiet + PATIENCE - time.monotonic()
                    if left <= 0:
                        return False
            if to_send:
                try:
                    to_send = to_send[connection.send(to_send) :]
                except BlockingIOError:
                    pass
                if not to_send:
                    continue  # more may have come in the meantime
            wanted = selectors.EVENT_READ | (selectors.EVENT_WRITE if to_send else 0)
            if wanted != listening:
                selector.modify(connection, wanted)
                listening = wanted
            for key, events in selector.select(left):
                if key.fileobj is ear:
                    with self._lock:
                        ear.recv(16)
                        self._woken = False
                elif events & selectors.EVENT_READ:
                    chunk = connection.recv(1 << 18)
                    if not chunk:
                        return False
                    received += chunk
                    self._heard = self._quiet = time.monotonic()
                    ends = self._receive(received)
                    if ends is not None:
                        return ends

    def _receive(self, received: bytearray) -> bool | None:
        """Takes the whole answers out of `received`. None to go on, otherwise what `_talk` answers."""
        at = 0
        try:
            while len(received) - at >= _HEADER_SIZE:
                magic, _, status, number, length = _HEADER.unpack_from(received, at)
                if magic != _MAGIC or length > _MAX_BODY:
                    return False  # and ask again
                end = at + _HEADER_SIZE + length
                if len(received) < end:
                    break
                body = bytes(memoryview(received)[at + _HEADER_SIZE : end])
                (crc,) = _CRC.unpack_from(received, at + 20)
                if crc != crc32(body, crc32(bytes(received[at : at + 20]))):
                    return False
                at = end
                ends = self._answer(number, _STATUSES[status] if status < len(_STATUSES) else "Unknown", body)
                if ends is not None:
                    return ends
        finally:
            del received[:at]
        return None

    def _answer(self, number: int, status: str, body: bytes) -> bool | None:
        if number == 0:
            # Zero is for all: the server is about to hang up.
            self._fail_all(LedgerError(status))
            return False
        with self._lock:
            if number not in self._waiting:
                return None  # it came too late
            if status == "NotLeader":
                # Nothing was changed, and the request goes to the leader instead.
                return self._follow_leader(body.decode("utf-8", "replace"))
            request = self._waiting.pop(number)
        self._pause = 0.01
        _settle(request.future, body if status == "Ok" else LedgerError(status))
        self._learn()
        return None

    def _follow_leader(self, text: str) -> bool:
        """Turns to the server that leads the cluster, which the one that was asked may have named."""
        try:
            leader = _parse_address(text)
        except ValueError:
            return False
        # It may be one that was added to the cluster since.
        if leader not in self._servers:
            self._servers.append(leader)
        index = self._servers.index(leader)
        if index == self._current:
            return False
        self._current = index
        return True

    def _learn(self) -> None:
        """So that the client still finds the cluster when all servers that it was told of at first are gone."""
        now = time.monotonic()
        if len(self._given) < 2 or now < self._learned + LEARN:
            return
        self._learned = now

        def heard(future: Future[bytes]) -> None:
            if future.exception() is not None:
                return
            here = self._servers[self._current]
            known = [_parse_address(server.address) for server in read_servers(future.result()) if server.address]
            self._servers = list(dict.fromkeys([*self._given, *known, here]))
            self._current = self._servers.index(here)

        with self._lock:
            if self.closing.is_set():
                return
            self._learning, future = self._send(_SERVERS, b"")
        future.add_done_callback(heard)


def _settle(future: Future[bytes], outcome: bytes | LedgerError) -> None:
    try:
        if isinstance(outcome, LedgerError):
            future.set_exception(outcome)
        else:
            future.set_result(outcome)
    except InvalidStateError:
        pass  # the one who asked has given up

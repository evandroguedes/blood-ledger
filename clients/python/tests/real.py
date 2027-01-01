"""For the tests: real servers, on directories of their own. Build the program first, in the main folder:

blood build tiger_blood.main -o tiger-blood
"""

from __future__ import annotations

import os
import re
import signal
import socket
import subprocess
import tempfile
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

MAIN = Path(__file__).resolve().parents[3]
PROGRAM = os.environ.get("TIGER_BLOOD", str(MAIN / "tiger-blood"))


class Running:
    """A server that runs. `said` is all that it has written."""

    def __init__(self, directory: str, *arguments: str):
        self.directory = directory
        self.said = ""
        self.process = subprocess.Popen([PROGRAM, "serve", directory, *arguments, "--cache", "128"], stderr=subprocess.PIPE, text=True)
        self._listening = threading.Event()
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()
        self._listening.wait(20)
        match = re.search(r"listening on 127\.0\.0\.1:(\d+)", self.said)
        if not match:
            self.stop()
            raise RuntimeError(f"the server did not start: {self.said}")
        self.port = int(match[1])
        self.address = f"127.0.0.1:{self.port}"

    def _read(self) -> None:
        assert self.process.stderr
        for line in self.process.stderr:
            self.said += line
            if "listening on" in line:
                self._listening.set()
        self._listening.set()

    def stop(self, how: int = signal.SIGKILL) -> int:
        self.process.send_signal(how)  # does nothing when it has stopped before
        code = self.process.wait(20)
        self._reader.join()
        assert self.process.stderr
        self.process.stderr.close()
        return code


def serve(directory: str, port: int = 0) -> Running:
    return Running(directory, "--listen", f"127.0.0.1:{port}")


@contextmanager
def one_server() -> Iterator[Running]:
    with tempfile.TemporaryDirectory(prefix="ledger-") as directory:
        server = serve(f"{directory}/bank")
        try:
            yield server
        finally:
            server.stop()


def free_port() -> int:
    with socket.create_server(("127.0.0.1", 0)) as probe:
        return probe.getsockname()[1]


def run(*arguments: str) -> str:
    return subprocess.run([PROGRAM, *arguments], check=True, capture_output=True, text=True).stdout


class Cluster:
    def __init__(self, directory: str, count: int):
        self.directory = directory
        self.addresses = [f"127.0.0.1:{free_port()}" for _ in range(count)]
        self.first = list(self.addresses)
        self.running: list[Running | None] = [None] * count
        for i in range(count):
            run("format", f"{directory}/{i}", "--replica", str(i), "--replicas", str(count))
        starting = [threading.Thread(target=self.start, args=(i,)) for i in range(count)]
        for thread in starting:
            thread.start()
        for thread in starting:
            thread.join()

    def start(self, i: int) -> None:
        # A server that was added later knows the others from the cluster itself.
        others = ["--cluster", ",".join(self.first)] if i < len(self.first) else []
        self.running[i] = Running(f"{self.directory}/{i}", *others, "--election-timeout", "300")

    def stop(self, i: int, how: int = signal.SIGKILL) -> None:
        server, self.running[i] = self.running[i], None
        if server:
            server.stop(how)

    def add(self) -> int:
        i = len(self.addresses)
        known = [address for address, running in zip(self.addresses, self.running) if running]
        address = f"127.0.0.1:{free_port()}"
        run("join", f"{self.directory}/{i}", "--cluster", ",".join(known), "--address", address)
        self.addresses.append(address)
        self.running.append(None)
        self.start(i)
        return i


@contextmanager
def a_cluster(count: int = 3) -> Iterator[Cluster]:
    with tempfile.TemporaryDirectory(prefix="ledger-") as directory:
        cluster = Cluster(directory, count)
        try:
            yield cluster
        finally:
            for i in range(len(cluster.running)):
                cluster.stop(i)

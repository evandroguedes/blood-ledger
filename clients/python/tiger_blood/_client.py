from __future__ import annotations

import asyncio
import struct
from collections.abc import AsyncIterator, Callable, Generator, Iterable, Iterator, Sequence
from concurrent.futures import TimeoutError as FutureTimeout
from typing import TypeVar

from . import _records as r
from ._link import LedgerError, Link
from ._records import (
    Account,
    AccountBalance,
    AccountResult,
    Change,
    PendingStatus,
    Server,
    Stats,
    Time,
    Transfer,
    TransferResult,
    nanoseconds,
)

T = TypeVar("T")

DEFAULT_ADDRESS = "127.0.0.1:7171"

# A call gives one request after the other and gets their answers, and returns what it is about. So
# both clients share the calls, and differ only in how they wait.
Call = Generator[tuple[int, bytes], bytes, T]


def _one(operation: int, body: bytes, read: Callable[[bytes], T]) -> Call[T]:
    return read((yield operation, body))


def _create(operation: int, body: bytes, read: Callable[[bytes], list[T]]) -> Call[list[T]]:
    results = read((yield operation, body))
    if len(results) * r.RECORD != len(body):
        raise LedgerError("BadAnswer")
    return results


def _in_parts(
    operation: int,
    write: Callable[[int, int, int, bool], bytes],
    read: Callable[[bytes], list[T]],
    timestamp_min: Time,
    timestamp_max: Time,
    limit: int,
    reversed: bool,
) -> Call[list[T]]:
    """The server looks at so much for one request and then says where to go on."""
    first, last = nanoseconds(timestamp_min), nanoseconds(timestamp_max)
    found: list[T] = []
    while len(found) < limit:
        body = yield operation, write(first, last, limit - len(found), reversed)
        found += read(body[8:])
        (on,) = struct.unpack_from("<Q", body)
        if on == 0:
            break
        if reversed:
            last = on
        else:
            first = on
    return found


def _numbers(*values: int) -> bytes:
    return r.pack(struct.Struct(f"<{len(values)}Q"), values, *values)


def _account_balances(account_id: int, first: Time, last: Time, limit: int, reversed: bool) -> Call[list[AccountBalance]]:
    account = r.write_u128(account_id)
    return _in_parts(14, lambda *rest: account + _numbers(*rest), r.read_balances, first, last, limit, reversed)


def _add_server(address: str) -> Call[tuple[int, list[Server]]]:
    return _one(10, address.encode(), lambda body: (struct.unpack_from("<Q", body, 16)[0], r.read_servers(body)))


class Client:
    """Talks to a server over one connection, which it opens when needed and opens again when it breaks.

    Any number of threads can use one client at the same time, and that is the fastest way: the
    server puts their calls into one batch.

    For a cluster, give the addresses of all its servers, as a list or with commas in between. The
    client finds the one that leads, and the next one when the lead changes hands.

    `timeout` is how many seconds a request may take.
    """

    def __init__(self, address: str | Sequence[str] = DEFAULT_ADDRESS, *, timeout: float = 30.0):
        self._link = Link(address, timeout)

    def __enter__(self) -> Client:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def close(self) -> None:
        """Hangs up. Requests that still wait for an answer fail with `Closed`."""
        self._link.close()

    def _run(self, call: Call[T]) -> T:
        link = self._link
        try:
            operation, body = next(call)
            while True:
                number, future = link.ask(operation, body)
                expired = False
                try:
                    answer = future.result(link.timeout)
                except FutureTimeout:
                    expired = True
                    raise link.no_answer() from None
                finally:
                    link.forget(number, expired)
                operation, body = call.send(answer)
        except StopIteration as done:
            result: T = done.value
            return result

    def create_accounts(self, accounts: Iterable[Account]) -> list[AccountResult]:
        """A result for each account, in order. Up to 8190 at once."""
        return self._run(_create(1, r.write_accounts(accounts), r.read_account_results))

    def create_transfers(self, transfers: Iterable[Transfer]) -> list[TransferResult]:
        """A result for each transfer, in order. Up to 8190 at once."""
        return self._run(_create(2, r.write_transfers(transfers), r.read_transfer_results))

    def lookup_accounts(self, ids: Iterable[int]) -> list[Account]:
        """Leaves out ids that do not exist."""
        return self._run(_one(3, r.write_ids(ids), r.read_accounts))

    def lookup_transfers(self, ids: Iterable[int]) -> list[Transfer]:
        """Leaves out ids that do not exist."""
        return self._run(_one(4, r.write_ids(ids), r.read_transfers))

    def account_transfers(self, account_id: int, *, limit: int = 100, before: Time = 0) -> list[Transfer]:
        """Newest first. For the next page, pass the last `timestamp` you got as `before`."""
        return self._run(_one(5, r.write_u128(account_id) + _numbers(nanoseconds(before), limit), r.read_transfers))

    def pending_statuses(self, ids: Iterable[int]) -> list[PendingStatus | None]:
        """One status for each id: `None` for a transfer that does not exist."""
        return self._run(_one(6, r.write_ids(ids), r.read_pending))

    def list_accounts(self, *, limit: int = 100, skip: int = 0) -> list[Account]:
        """Oldest first."""
        return self._run(_one(7, _numbers(skip, limit), r.read_accounts))

    def query_accounts(
        self,
        *,
        user_data_128: int = 0,
        user_data_64: int = 0,
        user_data_32: int = 0,
        ledger: int = 0,
        code: int = 0,
        timestamp_min: Time = 0,
        timestamp_max: Time = 0,
        limit: int = 100,
        reversed: bool = False,
    ) -> list[Account]:
        """The accounts that have all these values, oldest first. What is zero or left out doesn't matter.

        For the next page, pass the last `timestamp` you got, plus one, as `timestamp_min`. Fast with
        any of the `user_data` fields. With none of them, the server reads everything between the two
        timestamps.
        """
        filter = r.Filter(user_data_128, user_data_64, user_data_32, ledger, code)
        return self._run(_in_parts(12, filter.write, r.read_accounts, timestamp_min, timestamp_max, limit, reversed))

    def query_transfers(
        self,
        *,
        user_data_128: int = 0,
        user_data_64: int = 0,
        user_data_32: int = 0,
        ledger: int = 0,
        code: int = 0,
        timestamp_min: Time = 0,
        timestamp_max: Time = 0,
        limit: int = 100,
        reversed: bool = False,
    ) -> list[Transfer]:
        """The transfers that have all these values, oldest first. See `query_accounts`."""
        filter = r.Filter(user_data_128, user_data_64, user_data_32, ledger, code)
        return self._run(_in_parts(13, filter.write, r.read_transfers, timestamp_min, timestamp_max, limit, reversed))

    def account_balances(
        self,
        account_id: int,
        *,
        timestamp_min: Time = 0,
        timestamp_max: Time = 0,
        limit: int = 100,
        reversed: bool = False,
    ) -> list[AccountBalance]:
        """What an account with the flag `HISTORY` had after each of its transfers, oldest first.

        For what it had at some time: `timestamp_max=time, limit=1, reversed=True`.
        """
        return self._run(_account_balances(account_id, timestamp_min, timestamp_max, limit, reversed))

    def changes(self, *, after: Time = 0, limit: int = 1000) -> list[Change]:
        """What happened after the change at `after`, oldest first, and up to 2620 at a time.

        For the next ones, pass the last `timestamp` you got. None means that nothing else has
        happened yet.
        """
        return self._run(_one(15, _numbers(nanoseconds(after), limit), r.read_changes))

    def follow_changes(self, *, after: Time = 0, interval: float = 0.5) -> Iterator[Change]:
        """Everything that happened after `after`, and then everything that happens.

        It goes on until you leave the loop or close the client. When there is nothing new, it asks
        again after `interval` seconds.
        """
        while not self._link.closing.is_set():
            try:
                changes = self.changes(after=after)
            except LedgerError:
                if self._link.closing.is_set():
                    return
                raise
            for change in changes:
                yield change
                after = change.timestamp
            if not changes:
                self._link.closing.wait(interval)

    def stats(self) -> Stats:
        """The server's totals."""
        return self._run(_one(8, b"", r.read_stats))

    def servers(self) -> list[Server]:
        """The servers of the cluster."""
        return self._run(_one(9, b"", r.read_servers))

    def add_server(self, address: str) -> tuple[int, list[Server]]:
        """Adds a server to the cluster, which will listen at `address`. Its number, and all servers.

        `tiger-blood join` does this and makes the new server's directory too.
        """
        return self._run(_add_server(address))

    def remove_server(self, server: int) -> list[Server]:
        """Removes a server from the cluster for good, and answers who is left."""
        return self._run(_one(11, _numbers(server), r.read_servers))


class AsyncClient:
    """The same as `Client`, for asyncio: every call is awaited, and calls can overlap with `asyncio.gather`."""

    def __init__(self, address: str | Sequence[str] = DEFAULT_ADDRESS, *, timeout: float = 30.0):
        self._link = Link(address, timeout)

    async def __aenter__(self) -> AsyncClient:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.close()

    async def close(self) -> None:
        """Hangs up. Requests that still wait for an answer fail with `Closed`."""
        self._link.close()

    async def _run(self, call: Call[T]) -> T:
        link = self._link
        try:
            operation, body = next(call)
            while True:
                number, future = link.ask(operation, body)
                expired = False
                try:
                    answer = await asyncio.wait_for(asyncio.wrap_future(future), link.timeout)
                except asyncio.TimeoutError:
                    expired = True
                    raise link.no_answer() from None
                finally:
                    link.forget(number, expired)
                operation, body = call.send(answer)
        except StopIteration as done:
            result: T = done.value
            return result

    async def create_accounts(self, accounts: Iterable[Account]) -> list[AccountResult]:
        """A result for each account, in order. Up to 8190 at once."""
        return await self._run(_create(1, r.write_accounts(accounts), r.read_account_results))

    async def create_transfers(self, transfers: Iterable[Transfer]) -> list[TransferResult]:
        """A result for each transfer, in order. Up to 8190 at once."""
        return await self._run(_create(2, r.write_transfers(transfers), r.read_transfer_results))

    async def lookup_accounts(self, ids: Iterable[int]) -> list[Account]:
        """Leaves out ids that do not exist."""
        return await self._run(_one(3, r.write_ids(ids), r.read_accounts))

    async def lookup_transfers(self, ids: Iterable[int]) -> list[Transfer]:
        """Leaves out ids that do not exist."""
        return await self._run(_one(4, r.write_ids(ids), r.read_transfers))

    async def account_transfers(self, account_id: int, *, limit: int = 100, before: Time = 0) -> list[Transfer]:
        """Newest first. For the next page, pass the last `timestamp` you got as `before`."""
        return await self._run(_one(5, r.write_u128(account_id) + _numbers(nanoseconds(before), limit), r.read_transfers))

    async def pending_statuses(self, ids: Iterable[int]) -> list[PendingStatus | None]:
        """One status for each id: `None` for a transfer that does not exist."""
        return await self._run(_one(6, r.write_ids(ids), r.read_pending))

    async def list_accounts(self, *, limit: int = 100, skip: int = 0) -> list[Account]:
        """Oldest first."""
        return await self._run(_one(7, _numbers(skip, limit), r.read_accounts))

    async def query_accounts(
        self,
        *,
        user_data_128: int = 0,
        user_data_64: int = 0,
        user_data_32: int = 0,
        ledger: int = 0,
        code: int = 0,
        timestamp_min: Time = 0,
        timestamp_max: Time = 0,
        limit: int = 100,
        reversed: bool = False,
    ) -> list[Account]:
        """The accounts that have all these values, oldest first. See `Client.query_accounts`."""
        filter = r.Filter(user_data_128, user_data_64, user_data_32, ledger, code)
        return await self._run(_in_parts(12, filter.write, r.read_accounts, timestamp_min, timestamp_max, limit, reversed))

    async def query_transfers(
        self,
        *,
        user_data_128: int = 0,
        user_data_64: int = 0,
        user_data_32: int = 0,
        ledger: int = 0,
        code: int = 0,
        timestamp_min: Time = 0,
        timestamp_max: Time = 0,
        limit: int = 100,
        reversed: bool = False,
    ) -> list[Transfer]:
        """The transfers that have all these values, oldest first. See `Client.query_accounts`."""
        filter = r.Filter(user_data_128, user_data_64, user_data_32, ledger, code)
        return await self._run(_in_parts(13, filter.write, r.read_transfers, timestamp_min, timestamp_max, limit, reversed))

    async def account_balances(
        self,
        account_id: int,
        *,
        timestamp_min: Time = 0,
        timestamp_max: Time = 0,
        limit: int = 100,
        reversed: bool = False,
    ) -> list[AccountBalance]:
        """What an account with the flag `HISTORY` had after each of its transfers. See `Client.account_balances`."""
        return await self._run(_account_balances(account_id, timestamp_min, timestamp_max, limit, reversed))

    async def changes(self, *, after: Time = 0, limit: int = 1000) -> list[Change]:
        """What happened after the change at `after`, oldest first. See `Client.changes`."""
        return await self._run(_one(15, _numbers(nanoseconds(after), limit), r.read_changes))

    async def follow_changes(self, *, after: Time = 0, interval: float = 0.5) -> AsyncIterator[Change]:
        """Everything that happened after `after`, and then everything that happens. See `Client.follow_changes`."""
        while not self._link.closing.is_set():
            try:
                changes = await self.changes(after=after)
            except LedgerError:
                if self._link.closing.is_set():
                    return
                raise
            for change in changes:
                yield change
                after = change.timestamp
            if not changes:
                await asyncio.sleep(interval)

    async def stats(self) -> Stats:
        """The server's totals."""
        return await self._run(_one(8, b"", r.read_stats))

    async def servers(self) -> list[Server]:
        """The servers of the cluster."""
        return await self._run(_one(9, b"", r.read_servers))

    async def add_server(self, address: str) -> tuple[int, list[Server]]:
        """Adds a server to the cluster, which will listen at `address`. Its number, and all servers."""
        return await self._run(_add_server(address))

    async def remove_server(self, server: int) -> list[Server]:
        """Removes a server from the cluster for good, and answers who is left."""
        return await self._run(_one(11, _numbers(server), r.read_servers))

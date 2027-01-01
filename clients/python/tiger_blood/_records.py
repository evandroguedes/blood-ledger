"""The records of the ledger, and their form on the wire (docs/protocol.md)."""

from __future__ import annotations

import os
import struct
import threading
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from enum import Enum, IntFlag
from typing import Literal, TypeVar

from ._statuses import AccountStatus, TransferStatus

T = TypeVar("T")

MAX_BATCH = 8190
"""The most events or ids in one call."""

POST_ALL = (1 << 128) - 1
"""As the amount of a post: everything that was reserved."""

Time = int | datetime
"""Nanoseconds since 1970, or a `datetime` with a time zone."""

RECORD = 128
_LOW = (1 << 64) - 1
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)

_id_lock = threading.Lock()
_last_time = 0
_last_random = 0


def id() -> int:
    """A new unique id. Ids made later are larger, which the ledger stores fastest."""
    global _last_time, _last_random
    with _id_lock:
        now = time.time_ns() // 1_000_000
        if now > _last_time:
            _last_time = now
            # One bit is left free, so that counting up never spills into the time.
            _last_random = int.from_bytes(os.urandom(10), "little") >> 1
        else:
            _last_random += 1
        return _last_time << 80 | _last_random


def _after_fork() -> None:
    """Parent and child would count on from the same number."""
    global _id_lock, _last_time
    _id_lock = threading.Lock()
    _last_time = 0


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_after_fork)


class AccountFlags(IntFlag):
    NONE = 0
    LINKED = 1
    """This account succeeds or fails together with the next one in the batch."""
    DEBITS_MUST_NOT_EXCEED_CREDITS = 2
    """Refuse transfers that would take the account's debits past its credits."""
    CREDITS_MUST_NOT_EXCEED_DEBITS = 4
    """Refuse transfers that would take the account's credits past its debits."""
    HISTORY = 8
    """Keep the balances after every transfer, for `account_balances`. Can't be turned on later."""
    IMPORTED = 16
    """Bring in an account that exists elsewhere, with its own `timestamp`."""
    CLOSED = 32
    """Refuse all transfers, except voiding what is pending."""


class TransferFlags(IntFlag):
    NONE = 0
    LINKED = 1
    """This transfer succeeds or fails together with the next one in the batch."""
    PENDING = 2
    """Only reserve the amount, until another transfer posts or voids this one."""
    POST_PENDING = 4
    """Post the transfer `pending_id`: move its amount, or less, for good."""
    VOID_PENDING = 8
    """Cancel the transfer `pending_id`."""
    BALANCING_DEBIT = 16
    """Move at most `amount`, as much as the debit account's balance allows."""
    BALANCING_CREDIT = 32
    """Move at most `amount`, as much as the credit account's balance allows."""
    CLOSING_DEBIT = 64
    """Close the debit account. Needs `PENDING`."""
    CLOSING_CREDIT = 128
    """Close the credit account. Needs `PENDING`."""
    IMPORTED = 256
    """Bring in a transfer that happened elsewhere, with its own `timestamp`."""


@dataclass(slots=True)
class Account:
    """An account. To make one, leave out the four totals, which are the ledger's."""

    id: int
    ledger: int = 0
    """Which currency or asset. Money only moves between accounts of the same ledger."""
    code: int = 0
    """Your number for the kind of account."""
    flags: AccountFlags = AccountFlags.NONE
    user_data_128: int = 0
    user_data_64: int = 0
    user_data_32: int = 0
    timestamp: Time = 0
    """When it was created, in nanoseconds since 1970. Only sent with the flag `IMPORTED`."""
    debits_pending: int = 0
    debits_posted: int = 0
    credits_pending: int = 0
    credits_posted: int = 0


@dataclass(slots=True)
class Transfer:
    """A movement of money from the debit account to the credit account."""

    id: int
    """Yours to choose. Sending the same transfer twice answers `EXISTS` and moves nothing."""
    debit_account_id: int = 0
    credit_account_id: int = 0
    amount: int = 0
    ledger: int = 0
    code: int = 0
    """Your number for why the money moves."""
    flags: TransferFlags = TransferFlags.NONE
    pending_id: int = 0
    timeout: int = 0
    """Seconds until a pending transfer expires. Zero means never."""
    user_data_128: int = 0
    user_data_64: int = 0
    user_data_32: int = 0
    timestamp: Time = 0
    """When it was created, in nanoseconds since 1970. Only sent with the flag `IMPORTED`."""


@dataclass(slots=True)
class AccountResult:
    status: AccountStatus
    timestamp: int


@dataclass(slots=True)
class TransferResult:
    status: TransferStatus
    timestamp: int


class PendingStatus(Enum):
    NONE = "None"
    """It was never pending."""
    PENDING = "Pending"
    POSTED = "Posted"
    VOIDED = "Voided"
    EXPIRED = "Expired"


@dataclass(slots=True)
class AccountBalance:
    """What an account had after one of its transfers was made or expired, and when that was."""

    timestamp: int
    debits_pending: int
    debits_posted: int
    credits_pending: int
    credits_posted: int


@dataclass(slots=True)
class ChangedAccount:
    id: int
    user_data_128: int
    user_data_64: int
    user_data_32: int
    code: int
    timestamp: int
    """When it was created."""
    balance: AccountBalance | None
    """What it had right after the change. Only accounts with the flag `HISTORY` have this."""


class ChangeKind(Enum):
    """What a transfer did."""

    SINGLE_PHASE = "SinglePhase"
    TWO_PHASE_PENDING = "TwoPhasePending"
    TWO_PHASE_POSTED = "TwoPhasePosted"
    TWO_PHASE_VOIDED = "TwoPhaseVoided"
    TWO_PHASE_EXPIRED = "TwoPhaseExpired"
    """A pending transfer whose time was up."""
    UNKNOWN = "Unknown"


@dataclass(slots=True)
class Change:
    """Something that happened in the ledger."""

    kind: ChangeKind
    timestamp: int
    """When. Every change has another one, and later changes have larger ones."""
    transfer: Transfer
    debit_account: ChangedAccount
    credit_account: ChangedAccount


Role = Literal["leader", "follower", "candidate", "joining", "healing", "removed"]


@dataclass(slots=True)
class Stats:
    """Totals since the server started. The last seven are about its cluster."""

    accounts: int
    transfers: int
    clients: int
    uptime_ns: int
    busy_ns: int
    requests: int
    refused: int
    batches: int
    events: int
    servers: int
    """How many servers the cluster has. 1 for a ledger on its own."""
    server: int
    """Which of them answered, from 0."""
    role: Role
    """`joining` has not caught up yet, `healing` gets data from the others because its own was damaged."""
    leader: int | None
    """The server that leads, as far as this one knows."""
    term: int
    """How many elections there have been."""
    log: int
    """How many batches of the log have run on this server."""
    lag: int
    """For the leader: how many batches the slowest of the others has yet to confirm."""


@dataclass(slots=True)
class Server:
    server: int
    """Its number, which no other server of the cluster ever had."""
    address: str
    voter: bool
    """Whether it counts for a majority. A new one does once it has caught up."""


# --- Writing ---

_ACCOUNT_IN = struct.Struct("<QQ64xQQQI4xIHHQ")
_TRANSFER_IN = struct.Struct("<12QQIIIHHQ")
_FILTER = struct.Struct("<QQQIIHH4xQQQ")
_U128 = struct.Struct("<QQ")


def nanoseconds(moment: Time) -> int:
    if isinstance(moment, datetime):
        if moment.tzinfo is None:
            raise ValueError(f"a datetime needs a time zone, such as timezone.utc: {moment}")
        return (moment - _EPOCH) // timedelta(microseconds=1) * 1000
    return moment


def pack(form: struct.Struct, what: object, *values: int) -> bytes:
    try:
        return form.pack(*values)
    except struct.error as error:
        raise ValueError(f"a number that is negative, too large or not whole ({error}): {what}") from None


def _write_account(a: Account) -> bytes:
    # Balances are the ledger's, so there is nothing to send for them.
    moment = nanoseconds(a.timestamp) if a.flags & AccountFlags.IMPORTED else 0
    return pack(
        _ACCOUNT_IN, a, a.id & _LOW, a.id >> 64, a.user_data_128 & _LOW, a.user_data_128 >> 64,
        a.user_data_64, a.user_data_32, a.ledger, a.code, a.flags, moment,
    )  # fmt: skip


def _write_transfer(t: Transfer) -> bytes:
    # The ledger gives every event that is not imported its timestamp.
    moment = nanoseconds(t.timestamp) if t.flags & TransferFlags.IMPORTED else 0
    return pack(
        _TRANSFER_IN, t, t.id & _LOW, t.id >> 64, t.debit_account_id & _LOW, t.debit_account_id >> 64,
        t.credit_account_id & _LOW, t.credit_account_id >> 64, t.amount & _LOW, t.amount >> 64,
        t.pending_id & _LOW, t.pending_id >> 64, t.user_data_128 & _LOW, t.user_data_128 >> 64,
        t.user_data_64, t.user_data_32, t.timeout, t.ledger, t.code, t.flags, moment,
    )  # fmt: skip


def write_u128(value: int) -> bytes:
    return pack(_U128, value, value & _LOW, value >> 64)


def _write_all(items: Iterable[T], write: Callable[[T], bytes]) -> bytes:
    parts = [write(item) for item in items]
    if len(parts) > MAX_BATCH:
        raise ValueError(f"at most {MAX_BATCH} in one call, not {len(parts)}")
    return b"".join(parts)


def write_accounts(accounts: Iterable[Account]) -> bytes:
    return _write_all(accounts, _write_account)


def write_transfers(transfers: Iterable[Transfer]) -> bytes:
    return _write_all(transfers, _write_transfer)


def write_ids(ids: Iterable[int]) -> bytes:
    return _write_all(ids, write_u128)


@dataclass(slots=True)
class Filter:
    user_data_128: int
    user_data_64: int
    user_data_32: int
    ledger: int
    code: int

    def write(self, first: int, last: int, limit: int, reversed: bool) -> bytes:
        return pack(
            _FILTER, self, self.user_data_128 & _LOW, self.user_data_128 >> 64, self.user_data_64,
            self.user_data_32, self.ledger, self.code, reversed, first, last, limit,
        )  # fmt: skip


# --- Reading ---

_ACCOUNT_OUT = struct.Struct("<12QQI4xIHHQ")
_RESULT = struct.Struct("<QI4x")
_BALANCE = struct.Struct("<9Q")
_CHANGE = struct.Struct("<QII")
_SERVER = struct.Struct("<4Q")
CHANGE_SIZE = _CHANGE.size + 3 * RECORD


def _read_account(row: tuple[int, ...]) -> Account:
    return Account(
        id=row[0] | row[1] << 64,
        debits_pending=row[2] | row[3] << 64,
        debits_posted=row[4] | row[5] << 64,
        credits_pending=row[6] | row[7] << 64,
        credits_posted=row[8] | row[9] << 64,
        user_data_128=row[10] | row[11] << 64,
        user_data_64=row[12],
        user_data_32=row[13],
        ledger=row[14],
        code=row[15],
        flags=AccountFlags(row[16]),
        timestamp=row[17],
    )


def _read_transfer(row: tuple[int, ...]) -> Transfer:
    return Transfer(
        id=row[0] | row[1] << 64,
        debit_account_id=row[2] | row[3] << 64,
        credit_account_id=row[4] | row[5] << 64,
        amount=row[6] | row[7] << 64,
        pending_id=row[8] | row[9] << 64,
        user_data_128=row[10] | row[11] << 64,
        user_data_64=row[12],
        user_data_32=row[13],
        timeout=row[14],
        ledger=row[15],
        code=row[16],
        flags=TransferFlags(row[17]),
        timestamp=row[18],
    )


def _read_balance(row: tuple[int, ...]) -> AccountBalance:
    return AccountBalance(
        timestamp=row[0],
        debits_pending=row[1] | row[2] << 64,
        debits_posted=row[3] | row[4] << 64,
        credits_pending=row[5] | row[6] << 64,
        credits_posted=row[7] | row[8] << 64,
    )


def read_accounts(body: bytes) -> list[Account]:
    return [_read_account(row) for row in _ACCOUNT_OUT.iter_unpack(body)]


def read_transfers(body: bytes) -> list[Transfer]:
    return [_read_transfer(row) for row in _TRANSFER_IN.iter_unpack(body)]


def read_balances(body: bytes) -> list[AccountBalance]:
    return [_read_balance(row) for row in _BALANCE.iter_unpack(body)]


def read_account_results(body: bytes) -> list[AccountResult]:
    return [AccountResult(AccountStatus(status), moment) for moment, status in _RESULT.iter_unpack(body)]


def read_transfer_results(body: bytes) -> list[TransferResult]:
    return [TransferResult(TransferStatus(status), moment) for moment, status in _RESULT.iter_unpack(body)]


_PENDING = [None, *PendingStatus]


def read_pending(body: bytes) -> list[PendingStatus | None]:
    return [_PENDING[status] for (status,) in struct.iter_unpack("<I", body)]


_KINDS = list(ChangeKind)


def _read_change(body: bytes, at: int) -> Change:
    moment, kind, known = _CHANGE.unpack_from(body, at)

    def party(start: int, bit: int) -> ChangedAccount:
        a = _read_account(_ACCOUNT_OUT.unpack_from(body, start))
        balance = None
        if known & bit:
            balance = AccountBalance(moment, a.debits_pending, a.debits_posted, a.credits_pending, a.credits_posted)
        return ChangedAccount(a.id, a.user_data_128, a.user_data_64, a.user_data_32, a.code, nanoseconds(a.timestamp), balance)

    return Change(
        kind=_KINDS[min(kind, len(_KINDS) - 1)],
        timestamp=moment,
        transfer=_read_transfer(_TRANSFER_IN.unpack_from(body, at + 16)),
        debit_account=party(at + 16 + RECORD, 1),
        credit_account=party(at + 16 + 2 * RECORD, 2),
    )


def read_changes(body: bytes) -> list[Change]:
    return [_read_change(body, at) for at in range(0, len(body), CHANGE_SIZE)]


_ROLES: list[Role] = ["follower", "candidate", "leader", "joining", "healing", "removed"]
# What a server from before there were clusters leaves out: it is a ledger on its own.
_ALONE = (1, 0, 2, 0, 0, 0, 0)


def read_stats(body: bytes) -> Stats:
    row = [number for (number,) in struct.iter_unpack("<Q", body)][:16]
    row += _ALONE[len(row) - 9 :]
    role = _ROLES[row[11]] if row[11] < len(_ROLES) else "follower"
    # The largest number there is stands for nobody.
    leader = None if row[12] == _LOW else row[12]
    return Stats(*row[:11], role, leader, *row[13:])  # type: ignore[call-arg]


def read_servers(body: bytes) -> list[Server]:
    """The list of a cluster's servers, which follows three numbers."""
    servers = []
    for at in range(24, len(body), RECORD):
        number, voter, _, length = _SERVER.unpack_from(body, at)
        servers.append(Server(number, body[at + 32 : at + 32 + length].decode(), voter == 1))
    return servers

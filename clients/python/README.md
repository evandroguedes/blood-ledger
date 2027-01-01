# Python client

Talks to a [tiger-blood](../../README.md) server. It has no dependencies and needs Python 3.10 or newer.

It isn't on PyPI. Install it from GitHub, or from this folder with `pip install ./clients/python`:

```sh
pip install "git+https://github.com/evandroguedes/blood-ledger#subdirectory=clients/python"
```

```python
import tiger_blood as tb

client = tb.Client("127.0.0.1:7171")

client.create_accounts(
    [
        tb.Account(id=1, ledger=840, code=1),  # the bank's cash
        tb.Account(id=2, ledger=840, code=2, flags=tb.AccountFlags.DEBITS_MUST_NOT_EXCEED_CREDITS),  # Alice, who can't overdraw
    ]
)

results = client.create_transfers(
    [
        tb.Transfer(id=tb.id(), debit_account_id=1, credit_account_id=2, amount=5000, ledger=840, code=1),  # $50 in
        tb.Transfer(id=tb.id(), debit_account_id=2, credit_account_id=1, amount=8000, ledger=840, code=1),  # $80 out
    ]
)
print([result.status.name for result in results])  # ['CREATED', 'EXCEEDS_CREDITS']

[alice] = client.lookup_accounts([2])
print(alice.credits_posted - alice.debits_posted)  # 5000
client.close()
```

With asyncio, `AsyncClient` has the same calls, and each is awaited:

```python
import asyncio
import tiger_blood as tb


async def main():
    async with tb.AsyncClient("127.0.0.1:7171") as client:
        payments = [tb.Transfer(id=tb.id(), debit_account_id=1, credit_account_id=2, amount=100, ledger=840, code=1) for _ in range(50)]
        # Calls that overlap are fast, because the server puts them into one batch.
        await asyncio.gather(*(client.create_transfers([payment]) for payment in payments))
        print(len(await client.account_transfers(2)))


asyncio.run(main())
```

| Call | Answer |
|---|---|
| `create_accounts([...])`, `create_transfers([...])` | A `status` and a `timestamp` for each, up to 8190 at once |
| `lookup_accounts(ids)`, `lookup_transfers(ids)` | Those that exist |
| `account_transfers(id, limit=, before=)` | An account's transfers, newest first |
| `pending_statuses(ids)` | `PendingStatus.PENDING`, `POSTED`, `VOIDED`, `EXPIRED`, `NONE` (it was never pending), or Python's `None` (no such transfer) for each |
| `query_transfers(user_data_64=, ...)`, `query_accounts(...)` | Those with the same values, oldest first. See [queries](../../docs/reference.md#queries) |
| `account_balances(id, timestamp_min=, timestamp_max=, limit=, reversed=)` | What an account with the flag `HISTORY` had after each transfer |
| `changes(after=, limit=)` | What happened after a timestamp, oldest first |
| `for change in client.follow_changes(after=, interval=)` | The same, and then everything that happens, until you leave the loop or close the client. It asks every half second when nothing is new |
| `list_accounts(limit=, skip=)` | Accounts, oldest first |
| `stats()` | The server's totals |
| `servers()`, `add_server(address)`, `remove_server(number)` | The servers of a cluster, and changing them |
| `tb.id()` | A new id |

The names are those of the [reference](../../docs/reference.md), which has every field, flag and status. Flags and
statuses are in capitals: `ExceedsCredits` is `TransferStatus.EXCEEDS_CREDITS`. The [recipes](../../docs/recipes.md)
show how to do common things. They are written for Node.js, where `debit_account_id` is `debitAccountId`.

## Good to know

- **Amounts are whole numbers,** in the smallest unit, such as cents. A `float` is refused.
- **Timestamps** are nanoseconds since 1970. You can also pass a `datetime` with a time zone. To read one:
  `datetime.fromtimestamp(timestamp / 1e9, timezone.utc)`.
- **Without a `limit`** you get at most 100 rows, and 1000 from `changes`.
- **One client per process is enough.** Any number of threads can use it at the same time. It uses one connection. Use
  it only after the process has forked, as Gunicorn and `multiprocessing` may do: a client that was used before raises a
  `RuntimeError`.
- **When the connection breaks**, the client connects again and repeats what was not answered. A payment that went
  through before the break then answers `EXISTS`. Treat `CREATED` and `EXISTS` the same.
- **A cluster:** give the client the addresses of all servers, as
  `tb.Client("10.0.0.1:7171,10.0.0.2:7171,10.0.0.3:7171")` or as a list. It finds the leader, follows when the leader
  changes, and learns of new servers by itself.
- **When there is no answer** for 30 seconds (`timeout=`), the call raises a `LedgerError` whose `status` is
  `"NoAnswer"`. The payment may or may not have happened: send the same transfer, with the same id, again.
- **Other errors** have the server's reason as `status`, such as `"DiskFailed"`. A transfer that is refused is not an
  error: look at each result's `status`.

## Tests

```sh
blood build tiger_blood.main -o tiger-blood   # in the main folder
cd clients/python && python3 -m unittest
```

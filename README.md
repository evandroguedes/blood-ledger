# blood-ledger

A double-entry ledger written in [Blood](https://github.com/anomalyco/blood), based on
[TigerBeetle](https://github.com/tigerbeetle/tigerbeetle). It records money moving between accounts, saves every
transfer to disk before confirming it, and handles over a million transfers a second.

It is a library plus a command-line tool, and a ledger is one file.

> Blood is pre-alpha, and this ledger is new. Try it out, but don't keep real money in it yet.

## Try it

Install Blood 0.0.28 and Clang 16 or newer ([instructions](https://github.com/anomalyco/blood#get-started)), then:

```sh
blood build blood_ledger.main -o blood-ledger

./blood-ledger account bank.ledger 1                      # the bank's cash
./blood-ledger account bank.ledger 2 --no-overdraft       # a customer
./blood-ledger transfer bank.ledger 100 --debit 1 --credit 2 --amount 5000
./blood-ledger accounts bank.ledger
```

```text
ACCOUNT  LEDGER  CODE  DEBITS  CREDITS  PENDING DEBITS  PENDING CREDITS
      1       1     1    5000        0               0                0
      2       1     1       0     5000               0                0
```

The other commands are `post`, `void`, `history`, `audit` and `bench`; `--help` explains each.

## Use it from Blood

```rust
let db = ledger.open("bank.ledger")?
defer ledger.close(move db)?

// Ledger 840 is US dollars, in cents. Alice cannot spend more than she has.
let customer = ledger.AccountFlags { debits_must_not_exceed_credits: true }
let _ = db.create_accounts([
    ledger.Account { id: CASH, ledger: 840, code: 1 }
    ledger.Account { id: ALICE, ledger: 840, code: 2, flags: customer }
])?

// Alice pays in 50 dollars, then tries to take out 80.
let deposit = ledger.Transfer {
    id: ledger.u128(100), debit_account_id: CASH, credit_account_id: ALICE,
    amount: ledger.u128(5000), ledger: 840, code: 1,
}
let withdrawal = ledger.Transfer {
    id: ledger.u128(101), debit_account_id: ALICE, credit_account_id: CASH,
    amount: ledger.u128(8000), ledger: 840, code: 1,
}
let results = db.create_transfers([deposit, withdrawal])?
assert results[0].status == .Created
assert results[1].status == .ExceedsCredits
```

The whole program is in [`ledger/example_tests.blood`](ledger/example_tests.blood).

| Call | What it does |
|---|---|
| `ledger.open(path)`, `ledger.close(move db)` | Open or create a ledger file, and close it |
| `db.create_accounts([..])`, `db.create_transfers([..])` | Create up to 8190 at once, one result for each |
| `db.expire_pending()` | Give back holds that have timed out (creating anything does this too) |
| `db.state().account(id)`, `.transfer(id)`, `.pending_status(id)` | Look one up |
| `db.state().accounts()` | Every account |
| `db.state().account_transfers(id, limit, before)` | An account's transfers, newest first, in pages |
| `db.state().audit()` | Recompute every balance from the transfers and compare |

## The rules

- **An account** has four running totals: debits and credits, each posted and pending. Only transfers change them.
- **A transfer** moves an amount from a debit account to a credit account in the same `ledger` (currency). It can't be
  changed or deleted. To undo one, make the opposite transfer.
- **You choose the ids.** Sending a transfer again with the same id answers `Exists` and moves nothing, so
  after a timeout or crash you can safely resend. Use a new id for each new transfer.
- **Limits** are account flags: `debits_must_not_exceed_credits` for a customer balance,
  `credits_must_not_exceed_debits` for the reverse.
- **Two-phase transfers:** `pending` reserves an amount. A second transfer then posts it (all or part) with
  `post_pending`, or cancels it with `void_pending`. With a `timeout`, it expires by itself.
- **Linked transfers:** a run of transfers flagged `linked`, plus the one after it, succeed or fail together.
- **Balancing transfers** move as much as the balance allows, up to `amount`. **Closing transfers** freeze an account.

Names, checks and their order follow TigerBeetle, so its
[documentation](https://docs.tigerbeetle.com/reference/transfer/) mostly applies here too. [`types.blood`](ledger/types.blood)
documents every field and result.

## How it works

1. A batch is appended to the log file with a checksum, and synced to disk.
2. Only then does it run, in memory, one event after the other, and you get the results.
3. Opening a ledger runs the log again. The rules are deterministic, so it ends in the same state.

If power is lost mid-write, the unfinished batch at the end is dropped: nobody was told it succeeded. Damage
anywhere else makes `open` fail with `Corrupt` and leaves the file alone.

| File | Contents |
|---|---|
| [`types.blood`](ledger/types.blood) | Accounts, transfers, flags and results |
| [`state.blood`](ledger/state.blood) | The accounting rules, in memory |
| [`id_index.blood`](ledger/id_index.blood) | The hash index from ids to rows |
| [`log.blood`](ledger/log.blood) | The file format |
| [`db.blood`](ledger/db.blood) | `open`, `close` and durable batches |

## Speed

Measured with `blood-ledger bench` on a 4-core cloud VM (Xeon, 2.3 GHz). Every batch is synced to disk before it
is confirmed. The VM's disk syncs faster than a typical physical one, so expect small batches to be slower elsewhere.

| Accounts | Transfers | Batch size | Transfers/s | Median batch | Slowest batch |
|---:|---:|---:|---:|---:|---:|
| 10,000 | 1,000,000 | 8190 | 2,040,000 | 3.8 ms | 15 ms |
| 1,000,000 | 10,000,000 | 8190 | 1,370,000 | 5.6 ms | 29 ms |
| 10,000 | 200,000 | 100 | 348,000 | 0.2 ms | 7 ms |
| 10,000 | 5,000 | 1 | 8,400 | 0.09 ms | 3 ms |

Batch your transfers: one sync covers the whole batch. This times the ledger inside one program, with no network, so
don't compare it with TigerBeetle's own figures.

## What it doesn't do

- **No replication.** TigerBeetle runs as a cluster and survives losing a machine. This is one file on one machine:
  back it up.
- **No server.** One program has the ledger open at a time.
- **Everything is in memory**, about 170 to 185 bytes per transfer, and reopening replays the whole log, at 1.5 to 3
  million transfers a second here. That suits tens of millions of transfers, not billions.
- **Not included from TigerBeetle:** the `history` and `imported` flags, balance history, and queries by `user_data`.

## Tests

```sh
blood test
```

They cover each rule, run random batches against a simpler ledger that never rolls back, flip a bit in every byte
of a sample log, and cut the (simulated) power at every write and sync.

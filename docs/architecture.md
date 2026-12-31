# How it works

For people who want to change the code, or to know what they trust their money to. Each part names its file, whose
first comment says more.

```text
 programs ──TCP──▶ net/server.blood ──▶ ledger/db.blood ──▶ ledger/state.blood   the rules
                                          │    │                  │
                             log.blood ◀──┘    └──▶ checkpoint    ├─ pager.blood    pages in memory
                                                    .blood        ├─ index.blood    find rows by id
                                                                  └─ expiry.blood   timeouts
                                                                        └─ runs.blood   sorted files
```

## One batch

1. **Log.** The whole batch is appended to the log with a checksum, and synced to disk.
2. **Prepare.** The ledger works out which accounts and transfers the batch refers to, and reads the pages that are not
   in memory, all at the same time.
3. **Run.** The events run one after the other, in memory. The rules depend on nothing but the ledger and the batch, so
   running the same batch again always ends the same.
4. **Answer.** The results go back.
5. **Background work.** A small piece of checkpointing and merging is done, in proportion to the size of the batch.

One thread does all of this. Transfers touch shared balances, so running them side by side would need locks that cost
more than the work itself. TigerBeetle made the same choice.

## The files

A ledger is a directory:

| File | Contents |
|---|---|
| `log-N` | Batches that are not in a checkpoint yet ([log.blood](../ledger/log.blood)) |
| `accounts` | One row of 136 bytes per account, in the order of creation: the account, and its newest transfer |
| `transfers` | One row of 160 bytes per transfer: the transfer, its two accounts' rows, whether it is still pending, and the next older transfer of each account |
| `run-N` | Sorted lists that find a row by id, and pending transfers by the time they expire ([runs.blood](../ledger/runs.blood)) |
| `checkpoint` | The root: says which of all this counts ([checkpoint.blood](../ledger/checkpoint.blood)) |
| `lock` | Held by the program that has the ledger open |

`accounts` and `transfers` are made of pages of 4 KiB. Every page ends in a checksum that also covers which file and
page it is, so a damaged or misplaced page is noticed when it is read ([pager.blood](../ledger/pager.blood)).

## Memory

A fixed number of pages is in memory, 256 MiB by default. When a page is needed and there is no room, the one not used
for longest goes, more or less (the clock algorithm).

Ids are the hard part: each new transfer must be compared with all earlier ids, and there may be billions. The newest
ids are in a hash table. At each checkpoint they are sorted and written to a run. Whenever there are four runs of one
size, they are merged into one, so there are never many. Each run has a Bloom filter, which rules out 99 of 100 ids
that are not there by reading one page. And when ids grow over time, as those of `new_id()` do, a new id is larger than
everything in the runs, and nothing is read at all.

An account's history needs no index of its own. Each transfer remembers the previous transfer of both its accounts, so
the history is a list to walk along, newest first.

## Checkpoints

The log can't grow forever. After 262,144 events, or when half the memory is full of changed pages, the ledger takes a
checkpoint, after which the log before it is deleted.

The difficulty is that a crash can come at any moment, even halfway through writing a page. So the pages of the last
checkpoint are never changed in their place while they are still needed:

1. **Begin.** Every changed page is copied to `checkpoint.new`, and a new log starts. This is the only step that holds
   up batches.
2. **Runs.** The new ids and expiries go to new runs. This and the next steps are cut into small pieces that run
   between batches.
3. **Commit.** Everything is synced, then `checkpoint.new` is renamed to `checkpoint`. A rename happens completely or
   not at all, so from one moment to the next the new checkpoint counts.
4. **Apply.** The changed pages are copied from `checkpoint` to their places. A crash in the middle does no harm:
   opening the ledger copies them again.

## Opening after a crash

1. Read `checkpoint` and check it. Copy its pages to their places again.
2. Delete files that it doesn't mention: work that was not finished.
3. Run the batches in the log again.

If the log ends in the middle of a batch, the power went while it was written. Nobody was told that it was saved, so it
is dropped. Damage anywhere else is reported, and nothing is changed: see
[what can go wrong](operations.md#when-something-is-wrong).

How long this takes depends on the log, never on the size of the ledger. It is usually
less than a second, and a few seconds at worst.

## The server

One thread waits for all connections at once. In each turn it reads what has arrived, runs all complete requests, and
sends the answers ([server.blood](../net/server.blood)).

A sync to disk takes about as long for one transfer as for thousands. While one is going on, requests from other
clients arrive, and the next batch takes all of them together. So with more clients, each sync does more work, and
nobody has to configure anything.

A client that sends more than it reads is not read from until it catches up, so it can't fill the server's memory.

## Tests

`blood test` runs everything here except the last two, in less than a minute.

- **The rules**, one by one ([rules_tests.blood](../ledger/rules_tests.blood)).
- **Random batches** on two ledgers: one with as little memory as possible, frequent checkpoints and reopening, one that
  does none of it. They must agree on everything ([random_tests.blood](../ledger/random_tests.blood)).
- **Power loss** at every single write, sync and rename, on a simulated disk that loses or tears whatever was not
  synced. After each, the ledger must open and hold exactly the confirmed batches, or one more. The same with disks
  that are full or fail ([power_tests.blood](../ledger/power_tests.blood)).
- **Damage:** flipped bits anywhere in any file must be reported or harmless, never wrong data
  ([db_tests.blood](../ledger/db_tests.blood)).
- **The server** on a simulated network that delivers late, in pieces, and breaks connections, with power loss. The
  answers must be those of a ledger that ran one request after the other
  ([server_tests.blood](../net/server_tests.blood)).
- **The real thing:** the Node.js tests kill a running server again and again while clients pay. Every payment must
  arrive exactly once ([client.test.js](../clients/node/client.test.js)).
- **The documentation:** every example in [the recipes](recipes.md) runs
  ([docs.test.js](../clients/node/docs.test.js)).

The random tests run a few cases each time. For more, choose how many: `blood test ledger/power_tests.blood --seeds
0:1000`. A failure prints the command that repeats it.

To know that these tests find mistakes, 28 bugs were planted one at a time, such as a missing sync or a page written
too early. The tests found 27. The last one, a sync of the directory that some file systems need, makes no difference
on the simulated disk.

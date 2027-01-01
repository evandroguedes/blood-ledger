# tiger-blood

A double-entry ledger written in [Blood](https://github.com/anomalyco/blood), based on
[TigerBeetle](https://github.com/tigerbeetle/tigerbeetle). It records money moving between accounts, and never loses or
repeats a movement it has confirmed.

- **Fast:** around 800,000 transfers a second on a small cloud machine, each synced to disk before it is confirmed.
- **Scalable:** a ledger can be far larger than memory, and opens in seconds whatever its size.
- **Replicated:** three servers keep the same ledger and go on when one of them is lost, with every transfer that was
  confirmed. Five survive the loss of two.
- **Easy:** two kinds of records, accounts and transfers. Use it from the command line, as a server with clients for
  Node.js, Python and Go, over HTTP with JSON, or as a library in a Blood program. A dashboard shows it in the browser.

> **Not for real money yet.** Blood is pre-alpha, and this ledger is new. It is built and tested to be ready when Blood
> is. Until then, see [what to keep in mind](docs/operations.md#before-you-use-it-for-real-money).

This project was called blood-ledger until 2026-12-31, and its repository keeps that address. If you used it before,
[what the new name changes](docs/operations.md#coming-from-blood-ledger) is short, and your ledgers open as they are.

## Try it

Install Blood 0.0.28 and Clang 16 or newer ([instructions](https://github.com/anomalyco/blood#get-started)), then:

```sh
blood build tiger_blood.main --release -o tiger-blood

./tiger-blood account bank 1                      # the bank's cash
./tiger-blood account bank 2 --no-overdraft       # a customer
./tiger-blood transfer bank 100 --debit 1 --credit 2 --amount 5000
./tiger-blood accounts bank
```

```text
ACCOUNT  LEDGER  CODE  DEBITS  CREDITS  PENDING DEBITS  PENDING CREDITS
      1       1     1    5000        0               0                0
      2       1     1       0     5000               0                0
```

`bank` is a directory with the ledger in it. The other commands are `post`, `void`, `history`, `balances`,
`search`, `changes`, `serve`, `web`, `format`, `join`, `remove`, `replace`, `status`, `audit` and `bench`; `--help`
explains each.

## Use it from your programs

Start a server:

```sh
./tiger-blood serve bank          # listens on 127.0.0.1:7171
```

Any number of programs can use it at the same time. There are clients for [Node.js](clients/node/README.md),
[Python](clients/python/README.md) and [Go](clients/go/README.md), which can all do the same. This one is for Node.js:

```js
import { Client, id } from 'tiger-blood-client'
const client = new Client('127.0.0.1:7171')

// Ledger 840 is US dollars, in cents. Alice cannot spend more than she has.
await client.createAccounts([
  { id: 10, ledger: 840, code: 1 }, // the bank's cash
  { id: 11, ledger: 840, code: 2, flags: { debitsMustNotExceedCredits: true } }, // Alice
])

// Alice pays in 50 dollars, then tries to take out 80.
const results = await client.createTransfers([
  { id: id(), debitAccountId: 10, creditAccountId: 11, amount: 5000, ledger: 840, code: 1 },
  { id: id(), debitAccountId: 11, creditAccountId: 10, amount: 8000, ledger: 840, code: 1 },
])
console.log(results.map((result) => result.status)) // [ 'Created', 'ExceedsCredits' ]
```

The commands above also work on a running server: write its address where the directory goes, as in
`./tiger-blood accounts 127.0.0.1:7171`.

A Blood program can do without the server and open the directory itself. The calls are the same either way: replace
`ledger.open` by `ledger_net.connect("127.0.0.1:7171")` to use a server.

```rust
let db = ledger.open("bank")?
defer ledger.close(move db)?

let results = db.create_transfers([
    ledger.Transfer {
        id: ledger.new_id()?, debit_account_id: CASH, credit_account_id: ALICE,
        amount: ledger.u128(5000), ledger: 840, code: 1,
    }
])?
assert results[0].status == .Created
```

The whole program is in [`ledger/example_tests.blood`](ledger/example_tests.blood).

## See it in the browser, or use it over HTTP

```sh
./tiger-blood web 127.0.0.1:7171          # http://127.0.0.1:7180
```

![The dashboard: totals, transfers a second, the servers and the latest transfers](docs/dashboard.png)

The same address is a web API, for any language:

```sh
curl http://127.0.0.1:7180/v1/transfers -H 'Content-Type: application/json' -d '
  {"id": "101", "debit_account_id": "10", "credit_account_id": "11", "amount": "2500", "ledger": 840, "code": 1}'
curl http://127.0.0.1:7180/v1/accounts/11
```

Only this computer can reach it, unless you give it a token. [The web API and the dashboard](docs/web.md) has every
address, and what to do before others may use it.

## Run it as a cluster

One server is one machine and one disk. Three servers that keep the same ledger survive the loss of any one of them.
To try it on one machine:

```sh
for i in 0 1 2; do ./tiger-blood format bank-$i --replica $i --replicas 3; done
for i in 0 1 2; do ./tiger-blood serve bank-$i --cluster 127.0.0.1:7171,127.0.0.1:7172,127.0.0.1:7173 & done

./tiger-blood account 127.0.0.1:7171,127.0.0.1:7172,127.0.0.1:7173 1
./tiger-blood status 127.0.0.1:7171,127.0.0.1:7172,127.0.0.1:7173
```

```text
SERVER         ADDRESS       ROLE  TERM  LOG  ACCOUNTS  TRANSFERS
     0  127.0.0.1:7171     leader     1    2         1          0
     1  127.0.0.1:7172  follows 0     1    2         1          0
     2  127.0.0.1:7173  follows 0     1    2         1          0
```

One server leads, and a transfer is confirmed once two of the three have it on disk. Stop the leader, and within a
second or two another one leads. Programs take all three addresses and find the leader themselves:
`new Client('127.0.0.1:7171,127.0.0.1:7172,127.0.0.1:7173')`.

[Running a cluster](docs/operations.md#a-cluster) says how to set one up on three machines, what happens when servers
fail, and how to [add, remove and exchange servers](docs/operations.md#changing-the-servers) while it runs. Servers
repair each other: one whose disk returns damaged data, or that was away for long, gets what it needs from the others.

## The rules

- **An account** has four running totals: debits and credits, each posted and pending. Only transfers change them.
- **A transfer** moves an amount from a debit account to a credit account in the same `ledger` (currency). It can't be
  changed or deleted. To undo one, make the opposite transfer.
- **Your program chooses the ids.** Sending a transfer again with the same id answers `Exists` and moves nothing, so
  after a timeout or a crash you can safely send it again.
- **Limits** are flags of an account. A customer with `debits_must_not_exceed_credits` can't overdraw, however many
  payments arrive at once.
- **Holds:** a `pending` transfer reserves an amount. Another one posts it, all or part, or voids it. With a `timeout`
  it expires by itself.
- **Linked transfers** succeed or fail together.
- **Your own numbers,** such as an order or a customer, go in the `user_data` fields, and find the transfers again.
- **Past balances:** an account with the flag `history` knows what it had at any time.
- **Changes:** your program can follow everything that happens, in order, and miss nothing.
- **Importing:** accounts and transfers from another system keep their own dates.

Names and rules follow TigerBeetle, so what you know from there applies here.

## Documentation

| | |
|---|---|
| [Recipes](docs/recipes.md) | Fees, holds, refunds, currency exchange, statements, past balances, importing and more, ready to copy |
| [Reference](docs/reference.md) | Every field, flag, call, result and limit |
| [Web API and dashboard](docs/web.md) | Every address, how JSON looks, tokens and HTTPS |
| [Running it](docs/operations.md) | Setup, security, backups, monitoring, and what to do when something is wrong |
| [How it works](docs/architecture.md) | The files, the path of a batch, crash recovery and the tests |
| [Protocol](docs/protocol.md) | For writing a client in another language |

## Speed

Measured on a cloud machine with 4 cores (Xeon, 2.3 GHz). The server and the clients share it. A transfer counts once it
is synced to disk.

| What | Transfers a second | Median wait | 99% within |
|---|---:|---:|---:|
| 3 million transfers, 10,000 accounts, in batches of 8190 | 820,000 | 9 ms | 23 ms |
| The same through the server | 713,000 | 11 ms | 26 ms |
| The same through a cluster of three servers | 350,000 | 22 ms | 37 ms |
| 200 single payments under way at any time, from Node.js through the server | 88,000 | 1.9 ms | 6.8 ms |
| One client, one transfer at a time, without the server | 7,700 | 0.1 ms | 0.5 ms |
| **100 million transfers, 1 million accounts, 1 GB of memory** | 225,000 | 26 ms | 160 ms |

The last one ends with 19 GB on disk, and used 365 MB of its memory for the program and the rest for the operating
system's cache. After a crash, that ledger opens in 0.6 seconds. Its slowest batch took 0.56 seconds.

The cluster's three servers ran on this one machine and shared its cores and its disk with each other and the client.
On three machines each server has its own, and every batch adds one trip over the network between them. After its
leader is killed, a cluster confirms transfers again 1.1 to 1.9 seconds later, with the default settings.

This machine's disk syncs in about 0.1 ms. On a slower disk, small batches take longer. Try yours with
`./tiger-blood bench new-directory`.

[Compared with TigerBeetle](docs/benchmark-tigerbeetle.md) has both on one machine, and what is not equal between them.

Batch your transfers: one sync covers the whole batch. When many clients send small requests at the same time, the
server batches them for you.

## What it doesn't do

- **Its cluster follows Raft,** not TigerBeetle's own protocol. The guarantees are the same.
- **No passwords or encryption.** Only let your own programs reach the server
  ([more](docs/operations.md#security)). The web API can ask for a token, and leaves HTTPS to a proxy in front of it.
- **Changes go to your program,** not to a message broker such as RabbitMQ, which TigerBeetle can do by itself. A
  [few lines](docs/recipes.md#follow-everything-that-happens) pass them on.
- **Queries by `ledger`, `code` or time alone** read all rows of that time, because only `user_data` is indexed.

## Tests

```sh
blood test                              # everything on simulated disks and networks
blood build tiger_blood.main -o tiger-blood      # for the next three: real servers, killed again and again
(cd clients/node && node --test)
(cd clients/python && python3 -m unittest)
(cd clients/go && go test ./...)
```

They cut the power at every single write, fill the disk, flip bits, drop connections, and compare the results with a
simpler ledger that does none of that. They run whole clusters on a network that loses and reorders messages, crash
their servers, split them, cut their power, damage their disks or take them away, and add and remove servers all the
while. GitHub runs these around the clock with new cases ([Nonstop](https://github.com/evandroguedes/blood-ledger/actions/workflows/nonstop.yml)).
[More about the tests](docs/architecture.md#tests).

## License

[Apache 2.0](LICENSE), the same as TigerBeetle's.

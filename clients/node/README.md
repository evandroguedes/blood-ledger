# Node.js client

Talks to a [tiger-blood](../../README.md) server. It has no dependencies and needs Node.js 20.15 or newer.

It isn't on npm. Copy `index.js` and `index.d.ts` into your project, or install this folder:

```sh
npm install ./blood-ledger/clients/node
```

```js
import { Client, id } from 'tiger-blood-client'

const client = new Client('127.0.0.1:7171')

await client.createAccounts([
  { id: 1, ledger: 840, code: 1 }, // the bank's cash
  { id: 2, ledger: 840, code: 2, flags: { debitsMustNotExceedCredits: true } }, // Alice, who can't overdraw
])

const results = await client.createTransfers([
  { id: id(), debitAccountId: 1, creditAccountId: 2, amount: 5000, ledger: 840, code: 1 }, // $50 in
  { id: id(), debitAccountId: 2, creditAccountId: 1, amount: 8000, ledger: 840, code: 1 }, // $80 out
])
console.log(results.map((result) => result.status)) // [ 'Created', 'ExceedsCredits' ]

const [alice] = await client.lookupAccounts([2])
console.log(alice.creditsPosted - alice.debitsPosted) // 5000n
client.close()
```

| Call | Answer |
|---|---|
| `createAccounts([...])`, `createTransfers([...])` | `{ status, timestamp }` for each, up to 8190 at once |
| `lookupAccounts(ids)`, `lookupTransfers(ids)` | Those that exist |
| `accountTransfers(id, { limit, before })` | An account's transfers, newest first |
| `pendingStatuses(ids)` | `'Pending'`, `'Posted'`, `'Voided'`, `'Expired'`, `'None'`, or `undefined` for each |
| `queryTransfers({ userData64, ... })`, `queryAccounts({...})` | Those with the same values, oldest first. See [queries](../../docs/reference.md#queries) |
| `accountBalances(id, { timestampMin, timestampMax, limit, reversed })` | What an account with the flag `history` had after each transfer |
| `changes({ after, limit })` | What happened after a timestamp, oldest first |
| `for await (const change of client.followChanges({ after, interval }))` | The same, and then everything that happens, until you leave the loop or close the client. It asks every 500 ms when nothing is new |
| `listAccounts({ limit, skip })` | Accounts, oldest first |
| `stats()` | The server's totals |
| `id()` | A new id |

The [reference](../../docs/reference.md) has every field, flag and status, and the [recipes](../../docs/recipes.md)
show how to do common things.

## Good to know

- **Ids, amounts and timestamps are `BigInt`** (`5000n`), because they can be larger than a JavaScript number holds. You
  can pass ordinary whole numbers up to 2^53, and a `Date` for a time. `JSON.stringify` can't write a `BigInt`: use
  `String(amount)`.
- **One client per process is enough.** It uses one connection, and calls can overlap: `Promise.all` over many calls is
  fast, because the server puts them into one batch.
- **When the connection breaks**, the client connects again and repeats what was not answered. A payment that went
  through before the break then answers `Exists`. Treat `Created` and `Exists` the same.
- **A cluster:** give the client the addresses of all servers, as `new Client('10.0.0.1:7171,10.0.0.2:7171,10.0.0.3:7171')`
  or as an array. It finds the leader, and when the leader changes it finds the new one and repeats what was not
  answered. `stats()` then also says which server answered (`server` of `servers`), its `role` (`'leader'`,
  `'follower'`, `'candidate'`, `'joining'` for a new server that
  catches up, `'healing'` for one that repairs its data, or `'removed'`), the `leader`, the `term`, and how
  many batches it has run (`log`). `servers()` lists the cluster's servers, `addServer(address)` and
  `removeServer(number)` change them, and the client learns of new ones by itself.
- **When there is no answer** for 30 seconds (`timeout` in the options), the call fails with a `LedgerError` whose
  `status` is `NoAnswer`. The payment may or may not have happened: send the same transfer, with the same id, again.
- **Other errors** have the server's reason as `status`, such as `DiskFailed`. A transfer that is refused is not an
  error: look at each result's `status`.

## Tests

```sh
blood build tiger_blood.main -o tiger-blood   # in the main folder
cd clients/node && node --test
```

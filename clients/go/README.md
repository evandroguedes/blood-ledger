# Go client

Talks to a [tiger-blood](../../README.md) server. It has no dependencies and needs Go 1.23 or newer.

```sh
go get github.com/evandroguedes/blood-ledger/clients/go@main
```

```go
package main

import (
	"context"
	"fmt"
	"log"

	tigerblood "github.com/evandroguedes/blood-ledger/clients/go"
)

func main() {
	ctx := context.Background()
	client, err := tigerblood.Connect("127.0.0.1:7171")
	if err != nil {
		log.Fatal(err)
	}
	defer client.Close()

	bank, alice := tigerblood.U128(1), tigerblood.U128(2)
	_, err = client.CreateAccounts(ctx, []tigerblood.Account{
		{ID: bank, Ledger: 840, Code: 1}, // the bank's cash
		{ID: alice, Ledger: 840, Code: 2, Flags: tigerblood.AccountDebitsMustNotExceedCredits}, // she can't overdraw
	})
	if err != nil {
		log.Fatal(err)
	}

	results, err := client.CreateTransfers(ctx, []tigerblood.Transfer{
		{ID: tigerblood.NewID(), DebitAccountID: bank, CreditAccountID: alice, Amount: tigerblood.U128(5000), Ledger: 840, Code: 1}, // $50 in
		{ID: tigerblood.NewID(), DebitAccountID: alice, CreditAccountID: bank, Amount: tigerblood.U128(8000), Ledger: 840, Code: 1}, // $80 out
	})
	if err != nil {
		log.Fatal(err)
	}
	for _, result := range results {
		fmt.Println(result.Status) // Created, then ExceedsCredits
	}

	accounts, err := client.LookupAccounts(ctx, []tigerblood.Uint128{alice})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(accounts[0].CreditsPosted.Minus(accounts[0].DebitsPosted)) // 5000
}
```

Calls take a context first. They are:

| Call | Answer |
|---|---|
| `CreateAccounts(ctx, accounts)`, `CreateTransfers(ctx, transfers)` | A `Status` and a `Timestamp` for each, up to 8190 at once |
| `LookupAccounts(ctx, ids)`, `LookupTransfers(ctx, ids)` | Those that exist |
| `AccountTransfers(ctx, id, before, limit)` | An account's transfers, newest first |
| `PendingStatuses(ctx, ids)` | `PendingPending`, `PendingPosted`, `PendingVoided`, `PendingExpired`, `PendingNone` (it was never pending) or `PendingNotFound` for each |
| `QueryTransfers(ctx, Filter{UserData64: ...})`, `QueryAccounts(...)` | Those with the same values, oldest first. See [queries](../../docs/reference.md#queries) |
| `AccountBalances(ctx, id, Range{From, To, Limit, Reversed})` | What an account with the flag `AccountHistory` had after each transfer |
| `Changes(ctx, after, limit)` | What happened after a timestamp, oldest first |
| `for change, err := range client.FollowChanges(ctx, after, interval)` | The same, and then everything that happens, until you leave the loop, the context ends or the client is closed. It asks every half second when nothing is new |
| `ListAccounts(ctx, skip, limit)` | Accounts, oldest first |
| `Stats(ctx)` | The server's totals |
| `Servers(ctx)`, `AddServer(ctx, address)`, `RemoveServer(ctx, number)` | The servers of a cluster, and changing them |
| `NewID()` | A new id |

The names follow the [reference](../../docs/reference.md), which has every field, flag and status. Flags and statuses
begin with what they belong to: `history` is `AccountHistory`, and `ExceedsCredits` is `TransferExceedsCredits`. The
[recipes](../../docs/recipes.md) show how to do common things. They are written for Node.js.

## Good to know

- **Ids and amounts are `Uint128`,** because they can be larger than a Go number holds. `U128(5000)` makes one, `a == b`
  and `a.Cmp(b)` compare two, and `a.Minus(b)` is a `*big.Int`, because a balance can be negative. `Big()` and
  `Uint128FromBig` are for all other calculations. In JSON they are strings.
- **Timestamps** are nanoseconds since 1970. `At(t)` makes one from a `time.Time`, and `timestamp.Time()` goes back.
- **A limit of 0** stands for 100 rows, and for 1000 in `Changes`.
- **One client per process is enough.** Any number of goroutines can use it at the same time, and calls that overlap are
  fast, because the server puts them into one batch. It uses one connection.
- **When the connection breaks**, the client connects again and repeats what was not answered. A payment that went
  through before the break then answers `TransferExists`. Treat `TransferCreated` and `TransferExists` the same.
- **A cluster:** give the client the addresses of all servers, as
  `Connect("10.0.0.1:7171,10.0.0.2:7171,10.0.0.3:7171")`. It finds the leader, follows when the leader changes, and
  learns of new servers by itself.
- **When there is no answer** for 30 seconds (`Options{Timeout: ...}`) or until the context ends, the call fails with
  `ErrNoAnswer`. The payment may or may not have happened: send the same transfer, with the same id, again.
- **Other errors** are the server's, such as `ErrDiskFailed`. Compare them with `errors.Is`. A transfer that is refused
  is not an error: look at each result's `Status`.

## Tests

```sh
blood build tiger_blood.main -o tiger-blood   # in the main folder
cd clients/go && go test ./...
```

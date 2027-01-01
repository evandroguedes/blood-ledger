# Reference

What the ledger stores, what each field and flag does, and what every answer means. The rules, their names and
their order follow [TigerBeetle](https://docs.tigerbeetle.com/reference/), so its documentation is a good second
explanation.

Names here are as in Blood and Python (`debit_account_id`). The other clients write the same names as their languages
do: `debitAccountId` in Node.js and `DebitAccountID` in Go. See the pages of the clients for
[Node.js](../clients/node/README.md), [Python](../clients/python/README.md) and [Go](../clients/go/README.md).

- [Accounts](#accounts)
- [Transfers](#transfers)
- [Two-phase transfers](#two-phase-transfers)
- [Linked events](#linked-events)
- [Queries](#queries)
- [Past balances](#past-balances)
- [Changes](#changes)
- [Importing](#importing)
- [Calls](#calls)
- [Results for transfers](#results-for-transfers)
- [Results for accounts](#results-for-accounts)
- [Limits](#limits)

## Accounts

An account is four running totals. Only transfers change them.

| Field | Type | Meaning |
|---|---|---|
| `id` | u128 | Yours to choose. Unique, not 0 and not 2^128 - 1 |
| `debits_posted`, `credits_posted` | u128 | All that was ever debited and credited. They only grow |
| `debits_pending`, `credits_pending` | u128 | What pending transfers have reserved |
| `ledger` | u32 | The currency or asset, such as 840 for US dollars. Money only moves between accounts of the same ledger. Not 0 |
| `code` | u16 | Your number for the kind of account: cash, customer, fees. Not 0 |
| `user_data_128`, `_64`, `_32` | | Yours to use, for example for the id of a customer. [Find accounts](#queries) by them |
| `flags` | | See below |
| `timestamp` | u64 | When the account was created, in nanoseconds since 1970. Set by the ledger: send 0, unless the account is [imported](#importing) |

There is no `balance` field. A balance is one total minus the other, and which way round depends on the account:

- Customer deposits, fees earned, equity: `credits_posted - debits_posted`
- Cash, money owed to you: `debits_posted - credits_posted`
- What a customer can still spend: `credits_posted - debits_posted - debits_pending`

| Account flag | Meaning |
|---|---|
| `debits_must_not_exceed_credits` | Refuse transfers that would take debits, posted plus pending, past `credits_posted`. For customers who can't overdraw |
| `credits_must_not_exceed_debits` | The reverse, for example for a cash box |
| `linked` | This account and the next one in the batch are created together or not at all |
| `history` | Keep the balances after every transfer. See [past balances](#past-balances). Can't be turned on later |
| `imported` | The account comes from elsewhere, with its own `timestamp`. See [importing](#importing) |
| `closed` | Refuse every transfer except voiding a pending one |

An account can't be changed or deleted.

## Transfers

A transfer moves `amount` from one account to another: it adds it to the debits of one and the credits of the other.
Total debits therefore always equal total credits. A transfer can't be changed or deleted: to undo one, make the
opposite one.

| Field | Type | Meaning |
|---|---|---|
| `id` | u128 | Yours to choose. Unique, not 0 and not 2^128 - 1. Use `new_id()`, and see [ids and retries](#ids-and-retries) |
| `debit_account_id`, `credit_account_id` | u128 | Two different accounts of the same ledger |
| `amount` | u128 | In the smallest unit, such as cents. 0 is allowed |
| `ledger` | u32 | Must be the ledger of both accounts |
| `code` | u16 | Your number for why the money moved. Not 0 |
| `pending_id` | u128 | Only with `post_pending` and `void_pending`: the transfer to finish |
| `timeout` | u32 | Only with `pending`: seconds until it expires. 0 means never |
| `user_data_128`, `_64`, `_32` | | Yours to use, for example for an order number. [Find transfers](#queries) by them |
| `flags` | | See below |
| `timestamp` | u64 | When the transfer was created, in nanoseconds since 1970. Unique, and in the order in which the ledger ran them. Send 0, unless the transfer is [imported](#importing) |

| Transfer flag | Meaning |
|---|---|
| `linked` | This transfer and the next one in the batch succeed or fail together. See [linked events](#linked-events) |
| `pending` | Only reserve the amount. See [two-phase transfers](#two-phase-transfers) |
| `post_pending`, `void_pending` | Finish a pending transfer |
| `balancing_debit` | Move at most `amount`: as much as the debit account has (its credits minus its debits) |
| `balancing_credit` | Move at most `amount`: as much as the credit account is owed (its debits minus its credits) |
| `closing_debit`, `closing_credit` | Close that account. Needs `pending`. Voiding the transfer opens the account again |
| `imported` | The transfer happened elsewhere, with its own `timestamp`. See [importing](#importing) |

### Ids and retries

Every program loses an answer sometimes: the network breaks, or something restarts. **When you don't know whether a
transfer went through, send the same transfer again with the same id.** If it did, the answer is `Exists` and
nothing moves twice. If it didn't, it happens now.

So create the id first, store it with your order or payment, and only then send the transfer. A new id for every
attempt would pay twice.

`new_id()` makes ids from the time and 80 random bits. They grow over time, which is what the ledger stores fastest.
Any other unique number works too.

When a transfer fails for a reason that could change, such as too little money, its id is used up: sending it again
answers `IdAlreadyFailed`, even if there is enough money by then. So a late duplicate can never succeed after you
told someone that the payment failed. To try again, use a new id.

## Two-phase transfers

Card payments, bookings and withdrawals reserve money first and settle later.

1. A transfer with `pending` adds its amount to `debits_pending` and `credits_pending`. Reserved money counts against
   the balance limits, so it can't be spent twice.
2. A second transfer finishes it, with the first one's id as `pending_id` and a new id of its own:
   - `post_pending` moves the money for good. With `amount` set to `POST_ALL` it posts everything, with less it posts
     that much and gives the rest back.
   - `void_pending` gives everything back. Leave `amount` at 0.
3. With a `timeout`, the ledger voids the transfer by itself when the time is up.

Fields left at 0 in the second transfer are copied from the first. A pending transfer can be finished once.

`pending_status(id)` tells where a transfer stands: `None` (it was never pending), `Pending`, `Posted`, `Voided` or
`Expired`.

## Linked events

Events flagged `linked`, plus the first one after them that isn't, form a chain: all of them succeed or none does. Use
it for payments with a fee, or for exchanges between currencies.

When one event of a chain fails, it gets its own result and every other one gets `LinkedEventFailed`. A batch that ends
within a chain gets `LinkedEventChainOpen` for its last event, and that chain fails.

## Queries

`query_transfers(filter)` and `query_accounts(filter)` find what has the same values as the filter in these fields.
Fields that are 0 or left out don't matter.

| Field | Meaning |
|---|---|
| `user_data_128`, `_64`, `_32` | What you put in them |
| `ledger`, `code` | The currency, and your type number |
| `timestamp_min`, `timestamp_max` | The first and the last timestamp that count |
| `limit` | The most to answer. 8190 when left out, and 100 in Node.js, Python and Go |
| `reversed` | Newest first, instead of oldest first |

For the next page, ask again with the last `timestamp` you got plus one as `timestamp_min`, or minus one as
`timestamp_max` when `reversed`.

**Queries with a `user_data` field are fast,** however large the ledger is, because those are indexed. With several, all
must match, and the ledger follows all their indexes at the same time. **Queries without one read every row between
the two timestamps,** about 20 million a second while they fit in the machine's memory, so give them a time. Either way
the server does a small part at a time and serves others in between.

Fields that are 0 are not indexed and cost nothing. Each other one costs about 28 bytes on disk, and
[some speed](benchmark-tigerbeetle.md#with-tags-and-past-balances).

## Past balances

An account with the flag `history` keeps what it had after each of its transfers. `account_balances(id, filter)` answers
that, oldest first: a `timestamp` and the four totals for each. The filter has `timestamp_min`, `timestamp_max`, `limit`
and `reversed`, which mean the same as in [queries](#queries).

For what it had at one moment, ask for the last one until then: that moment as `timestamp_max`, with `limit` 1 and
`reversed`. No answer means that it had nothing yet.

There is also one for each pending transfer that expires, so the pending totals are right at any time. This differs from
TigerBeetle, which leaves those out.

Each one takes about 110 bytes on disk. An account without the flag has none, and always answers an empty list.

## Changes

`changes(after, limit)` answers what happened in the ledger after the timestamp `after`, oldest first. 0 starts from the
beginning. For the next ones, pass the last `timestamp` you got. An empty answer means that nothing else has happened
yet.

| Field | Meaning |
|---|---|
| `kind` | `SinglePhase`, `TwoPhasePending`, `TwoPhasePosted`, `TwoPhaseVoided`, or `TwoPhaseExpired` |
| `timestamp` | When. Every change has another one |
| `transfer` | The transfer that did it. For `TwoPhaseExpired`, the pending transfer whose time was up |
| `debit_account`, `credit_account` | Their `id`, `user_data`, `code` and `timestamp`, and their `balance` right after the change, if they have the flag `history` |

**Nothing is missed and nothing comes late.** Once you have seen a change, no earlier one appears. So a program only has
to store the last timestamp that it has dealt with, in the same step as its own work, and goes on from there after a
restart. If it stores it in a step of its own, it may see the last changes twice after a crash.

New accounts are not in the list, as in TigerBeetle. TigerBeetle has the balances of every account there, and here only
those with `history` have them.

`tiger-blood changes LEDGER --follow` prints them as JSON, one per line, in the form of TigerBeetle's messages.

## Importing

To bring in what happened before, give accounts and transfers the flag `imported` and their own `timestamp`, in
nanoseconds since 1970. All other rules apply as always. In addition:

- **All events of a batch are imported, or none is.**
- **Oldest first.** Each timestamp must be later than that of the last account, or for a transfer, of the last transfer.
  The ledger adds to the end, so it can't take in the past once new transfers were made.
- **Every timestamp is unique,** also between accounts and transfers, and lies in the past.
- **A transfer comes after its accounts:** they need earlier timestamps.
- **No `timeout`.** A pending transfer can be imported, and posted or voided by another one later.

So import all accounts first, then all transfers, and then start to use the ledger. When several have the same time, add
1, 2, 3 nanoseconds. An import that was interrupted can start again from the beginning: what is there answers `Exists`.

## Calls

| Call | Answer |
|---|---|
| `create_accounts([...])` | A result for each account, in order |
| `create_transfers([...])` | A result for each transfer, in order |
| `lookup_accounts([id, ...])` | The accounts, in the same order, without those that don't exist |
| `lookup_transfers([id, ...])` | The transfers, in the same order, without those that don't exist |
| `pending_status(id)` | Where a two-phase transfer stands |
| `account_transfers(id, limit, before)` | An account's transfers, newest first. For the next page, pass the last `timestamp` you got as `before` |
| `query_accounts(filter)`, `query_transfers(filter)` | What has the same values as the filter. See [queries](#queries) |
| `account_balances(id, filter)` | What an account had after each of its transfers. See [past balances](#past-balances) |
| `changes(after, limit)` | What happened after a time. See [changes](#changes). In Node.js, Python and Go also `followChanges()`, which waits for new ones |
| `accounts(limit, skip)` | Accounts in the order they were created |
| `servers()`, `add_server(address)`, `remove_server(id)` (server) | The servers of [a cluster](operations.md#changing-the-servers), and changing them. Also in the other clients |
| `stats()` (server) | Totals since the server started. In [a cluster](operations.md#a-cluster), also which server answered, whether it leads, and how far it is |
| `audit()` (directory only) | Reads everything and checks it, see [operations](operations.md#checking-a-ledger) |

The events of a batch run in order, and each one sees the effects of those before it. Events that fail don't stop
the others, unless they are linked. Each result has a `status` and a `timestamp`: when the event was created, or for
a failure, when it was tried.

An answer to a `create` call means that the batch is on disk. Reads always see every batch that was answered before.

With [a cluster](operations.md#a-cluster), give `connect` the addresses of all servers, as in
`ledger_net.connect("10.0.0.1:7171,10.0.0.2:7171,10.0.0.3:7171")`. An answer to a `create` call then means that the
batch is on the disks of most servers, and reads still see every batch that was answered before, whichever server
leads by then.

## Results for transfers

The numbers are those on the [wire](protocol.md), and the same as TigerBeetle's.

**It is there**

| Status | Number | Meaning |
|---|---:|---|
| `Created` | 4294967295 | The transfer was made now |
| `Exists` | 46 | The same transfer was made before. Nothing moved |

**Not possible right now.** The id is used up: to try again, use a new one.

| Status | Number | Meaning |
|---|---:|---|
| `ExceedsCredits` | 54 | Not enough money: the debit account's debits would pass its credits |
| `ExceedsDebits` | 55 | The credit account's credits would pass its debits |
| `DebitAccountNotFound`, `CreditAccountNotFound` | 21, 22 | No account with this id |
| `PendingTransferNotFound` | 25 | No transfer with the id in `pending_id` |
| `DebitAccountAlreadyClosed`, `CreditAccountAlreadyClosed` | 65, 66 | The account is closed |
| `IdAlreadyFailed` | 68 | This id failed before for one of the reasons above |

**Chains**

| Status | Number | Meaning |
|---|---:|---|
| `LinkedEventFailed` | 1 | Another event of the chain failed |
| `LinkedEventChainOpen` | 2 | The batch ended in the middle of a chain |

**The pending transfer can't be finished like this**

| Status | Number | Meaning |
|---|---:|---|
| `PendingTransferNotPending` | 26 | It was an ordinary transfer |
| `PendingTransferAlreadyPosted`, `PendingTransferAlreadyVoided` | 33, 34 | It was finished before |
| `PendingTransferExpired` | 35 | Its time was up |
| `ExceedsPendingTransferAmount` | 31 | Can't post more than was reserved |
| `PendingTransferHasDifferentAmount` | 32 | Voiding part of the amount is not possible |
| `PendingTransferHasDifferentDebitAccountId`, `...CreditAccountId`, `...Ledger`, `...Code` | 27, 28, 29, 30 | This field is neither 0 nor the same as in the pending transfer |

**This id belongs to another transfer.** Look at your program: two different payments share an id.

| Status | Number |
|---|---:|
| `ExistsWithDifferentFlags` | 36 |
| `ExistsWithDifferentDebitAccountId`, `ExistsWithDifferentCreditAccountId` | 37, 38 |
| `ExistsWithDifferentAmount` | 39 |
| `ExistsWithDifferentPendingId` | 40 |
| `ExistsWithDifferentUserData128`, `...64`, `...32` | 41, 42, 43 |
| `ExistsWithDifferentTimeout`, `ExistsWithDifferentCode`, `ExistsWithDifferentLedger` | 44, 45, 67 |

**It can't be [imported](#importing) like this**

| Status | Number | Meaning |
|---|---:|---|
| `ImportedEventExpected`, `ImportedEventNotExpected` | 56, 57 | The first event of the batch is imported and this one isn't, or the other way round |
| `ImportedEventTimestampOutOfRange` | 58 | 0, or not below 2^63 |
| `ImportedEventTimestampMustNotAdvance` | 59 | It is not in the past |
| `ImportedEventTimestampMustNotRegress` | 60 | It is not later than that of the last transfer that was made or expired, or an account has it |
| `ImportedEventTimestampMustPostdateDebitAccount`, `...CreditAccount` | 61, 62 | The account is not older than the transfer |
| `ImportedEventTimeoutMustBeZero` | 63 | |

**The transfer makes no sense.** Look at your program: the same transfer can never succeed.

| Status | Number | Meaning |
|---|---:|---|
| `TimestampMustBeZero` | 3 | The ledger sets the time, unless the event is `imported` |
| `IdMustNotBeZero`, `IdMustNotBeIntMax` | 5, 6 | |
| `FlagsAreMutuallyExclusive` | 7 | For example `post_pending` with `void_pending`, or with `pending` |
| `DebitAccountIdMustNotBeZero`, `...IntMax` | 8, 9 | |
| `CreditAccountIdMustNotBeZero`, `...IntMax` | 10, 11 | |
| `AccountsMustBeDifferent` | 12 | |
| `PendingIdMustBeZero` | 13 | Only `post_pending` and `void_pending` use `pending_id` |
| `PendingIdMustNotBeZero`, `...IntMax`, `PendingIdMustBeDifferent` | 14, 15, 16 | |
| `TimeoutReservedForPendingTransfer` | 17 | Only `pending` transfers can have a `timeout` |
| `LedgerMustNotBeZero`, `CodeMustNotBeZero` | 19, 20 | |
| `AccountsMustHaveTheSameLedger` | 23 | See [currency exchange](recipes.md#exchange-currencies) |
| `TransferMustHaveTheSameLedgerAsAccounts` | 24 | |
| `ClosingTransferMustBePending` | 64 | |
| `OverflowsDebitsPending`, `OverflowsCreditsPending` | 47, 48 | A total would pass 2^128 - 1 |
| `OverflowsDebitsPosted`, `OverflowsCreditsPosted` | 49, 50 | |
| `OverflowsDebits`, `OverflowsCredits` | 51, 52 | |
| `OverflowsTimeout` | 53 | |

When several apply, the ledger answers the first one it checks, in the order of `TransferStatus` in
[`types.blood`](../ledger/types.blood).

## Results for accounts

| Status | Number | Meaning |
|---|---:|---|
| `Created` | 4294967295 | The account was made now |
| `Exists` | 21 | The same account was made before |
| `LinkedEventFailed`, `LinkedEventChainOpen` | 1, 2 | As for transfers |
| `TimestampMustBeZero` | 3 | |
| `IdMustNotBeZero`, `IdMustNotBeIntMax` | 6, 7 | |
| `FlagsAreMutuallyExclusive` | 8 | An account can have one of the two limits, not both |
| `DebitsPendingMustBeZero`, `DebitsPostedMustBeZero` | 9, 10 | Balances start at zero. To bring in balances, make transfers |
| `CreditsPendingMustBeZero`, `CreditsPostedMustBeZero` | 11, 12 | |
| `LedgerMustNotBeZero`, `CodeMustNotBeZero` | 13, 14 | |
| `ExistsWithDifferentFlags` | 15 | This id belongs to another account |
| `ExistsWithDifferentUserData128`, `...64`, `...32` | 16, 17, 18 | |
| `ExistsWithDifferentLedger`, `ExistsWithDifferentCode` | 19, 20 | |
| `ImportedEventExpected`, `ImportedEventNotExpected` | 22, 23 | See [importing](#importing), and the same for transfers |
| `ImportedEventTimestampOutOfRange`, `...MustNotAdvance`, `...MustNotRegress` | 24, 25, 26 | |

## Limits

| | |
|---|---:|
| Events or ids in one call | 8,190 |
| Accounts | 4,294,967,280 |
| Transfers | 100,000,000,000 |
| Amounts and balances | 2^128 - 1 |

## Not included from TigerBeetle

- **Sending changes to a message broker** by itself. Here your program [asks for them](#changes).
- **An index for every field.** TigerBeetle has one for `ledger`, `code`, `amount` and more. Here only `user_data` is
  indexed, and other queries read the rows.
- **Filters in the list of an account's transfers,** by `user_data`, `code` or side.

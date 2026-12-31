# Recipes

How common money movements look as transfers. The examples use the [Node.js client](../clients/node/README.md), and
the tests run every one of them. They share these accounts, all in ledger 840 (US dollars, in cents) except the last
two, which are in ledger 978 (euros):

```js
await client.createAccounts([
  { id: 1, ledger: 840, code: 1 }, //                                            our bank account
  { id: 2, ledger: 840, code: 2 }, //                                            fees we earned
  { id: 10, ledger: 840, code: 10, flags: { debitsMustNotExceedCredits: true } }, // Alice
  { id: 11, ledger: 840, code: 10, flags: { debitsMustNotExceedCredits: true } }, // Bob
  { id: 3, ledger: 840, code: 3 }, //                                            our dollars for exchange
  { id: 4, ledger: 978, code: 3 }, //                                            our euros for exchange
  { id: 20, ledger: 978, code: 10, flags: { debitsMustNotExceedCredits: true } }, // Alice's euros
])
```

In each transfer, money leaves the debit account and reaches the credit account. For customers that reads naturally.
For our own bank account it is the other way round, as in all bookkeeping: money that arrives is a debit.

## Pay in and pay out

```js
await client.createTransfers([
  { id: id(), debitAccountId: 1, creditAccountId: 10, amount: 50_000, ledger: 840, code: 1 }, // Alice pays in $500
  { id: id(), debitAccountId: 10, creditAccountId: 1, amount: 2_000, ledger: 840, code: 2 }, //  and takes out $20
])
```

## Read a balance

```js
const [alice] = await client.lookupAccounts([10])
const balance = alice.creditsPosted - alice.debitsPosted
const spendable = balance - alice.debitsPending
```

## Pay with a fee

Bob gets $100 and we get $1, or nothing happens at all. `linked` ties a transfer to the one after it.

```js
await client.createTransfers([
  { id: id(), debitAccountId: 10, creditAccountId: 11, amount: 10_000, ledger: 840, code: 3, flags: { linked: true } },
  { id: id(), debitAccountId: 10, creditAccountId: 2, amount: 100, ledger: 840, code: 4 },
])
```

## Refuse to overdraw

Bob has $100 and tries to pay $300. The flag on his account makes the ledger refuse, however many payments arrive at
the same moment.

```js
const [result] = await client.createTransfers([
  { id: id(), debitAccountId: 11, creditAccountId: 10, amount: 30_000, ledger: 840, code: 3 },
])
result.status // 'ExceedsCredits'
```

## Hold money, then charge it

A hotel reserves $80 for up to an hour, and charges $65 of it when the guest leaves. The other $15 are free again.

```js
const hold = id()
await client.createTransfers([
  { id: hold, debitAccountId: 10, creditAccountId: 11, amount: 8_000, ledger: 840, code: 5, timeout: 3600, flags: { pending: true } },
])

await client.createTransfers([{ id: id(), pendingId: hold, amount: 6_500, flags: { postPending: true } }])
```

To charge everything, post `POST_ALL`. To cancel, void it:

```js
const booking = id()
await client.createTransfers([
  { id: booking, debitAccountId: 10, creditAccountId: 11, amount: 8_000, ledger: 840, code: 5, flags: { pending: true } },
])

await client.createTransfers([{ id: id(), pendingId: booking, flags: { voidPending: true } }])
```

## Refund

A transfer can't be deleted. Make the opposite one, and keep the first one's id with it.

```js
const payment = { id: id(), debitAccountId: 10, creditAccountId: 11, amount: 1_200, ledger: 840, code: 3 }
await client.createTransfers([payment])

await client.createTransfers([
  { id: id(), debitAccountId: 11, creditAccountId: 10, amount: 1_200, ledger: 840, code: 6, userData128: payment.id },
])
```

## Exchange currencies

Money never moves between ledgers. We buy Alice's dollars and sell her euros, in two linked transfers with our own
accounts in between. The rate is yours to decide, and both amounts show what it was.

```js
await client.createTransfers([
  { id: id(), debitAccountId: 10, creditAccountId: 3, amount: 11_000, ledger: 840, code: 7, flags: { linked: true } }, // $110
  { id: id(), debitAccountId: 4, creditAccountId: 20, amount: 10_000, ledger: 978, code: 7 }, //                        €100
])
```

## Empty an account

`balancingDebit` moves what is there, up to `amount`, so there is no need to read the balance first.

```js
await client.createTransfers([
  { id: id(), debitAccountId: 11, creditAccountId: 1, amount: POST_ALL, ledger: 840, code: 2, flags: { balancingDebit: true } },
])
```

## Close an account

A pending transfer with `closingDebit` closes the account. Voiding it opens the account again.

```js
const closing = id()
await client.createTransfers([
  { id: closing, debitAccountId: 11, creditAccountId: 1, amount: 0, ledger: 840, code: 8, flags: { pending: true, closingDebit: true } },
])
const [refused] = await client.createTransfers([
  { id: id(), debitAccountId: 10, creditAccountId: 11, amount: 100, ledger: 840, code: 3 },
])
refused.status // 'CreditAccountAlreadyClosed'

await client.createTransfers([{ id: id(), pendingId: closing, flags: { voidPending: true } }])
```

## Show a statement

Newest first, in pages. The `timestamp` of the last transfer leads to the next page.

```js
let before = 0n
for (;;) {
  const page = await client.accountTransfers(10, { limit: 5, before })
  for (const t of page) {
    if (t.flags.pending || t.flags.voidPending) continue // only reserved or released, so nothing moved
    console.log(t.timestamp, t.creditAccountId === 10n ? t.amount : -t.amount)
  }
  if (page.length < 5) break
  before = page.at(-1).timestamp
}
```

The amounts add up to the balance. A transfer that was held first is listed when it was posted, with the amount that
really moved.

## Bring in existing balances

Accounts start at zero, so give each one its balance with a transfer from an account made for this:

```js
await client.createAccounts([{ id: 5, ledger: 840, code: 9 }])
await client.createTransfers([
  { id: id(), debitAccountId: 5, creditAccountId: 11, amount: 4_321, ledger: 840, code: 9 },
])
```

## Pay exactly once

Make the id once, store it with the order, and send the same transfer until there is an answer.

```js
const order = { number: 1001, transferId: id() } // saved in your database first

async function charge(order) {
  const [{ status }] = await client.createTransfers([
    { id: order.transferId, debitAccountId: 10, creditAccountId: 11, amount: 700, ledger: 840, code: 3 },
  ])
  return status === 'Created' || status === 'Exists'
}

await charge(order) // true
await charge(order) // true, and Alice paid once
```

# The web API and the dashboard

One command shows a ledger in the browser, and offers it to any program that can send HTTP and JSON:

```sh
tiger-blood serve bank                     # the server, as always
tiger-blood web 127.0.0.1:7171             # the dashboard and the API, at http://127.0.0.1:7180
```

For a cluster, give it the addresses of all servers, with commas in between. It finds the leader by itself.

![The dashboard: totals, transfers a second, the servers and the latest transfers](dashboard.png)

- [The dashboard](#the-dashboard)
- [Security](#security)
- [A first payment](#a-first-payment)
- [How JSON looks](#how-json-looks)
- [Creating](#creating)
- [Reading](#reading)
- [Following changes](#following-changes)
- [Status and health](#status-and-health)
- [Errors](#errors)
- [Options and limits](#options-and-limits)

Use one of the clients for [Node.js](../clients/node/README.md), [Python](../clients/python/README.md) or
[Go](../clients/go/README.md) where you can: they are faster, and repeat by themselves what was not answered. The web API
is for everything else.

## The dashboard

It shows how many accounts and transfers there are, how many transfers come in each second, how each server is, and what
happened last. You can search accounts and transfers by ledger, code, `user_data` and day, look up an id, and see an
account with its balance, its transfers and, with the flag `history`, its balance over time.

It only reads. Nobody can move money with a click.

Amounts are shown as the ledger has them, in the smallest unit: 5,000 is 50 dollars if you count in cents.

## Security

**Whoever reaches the web API can read everything and move money,** the same as with the [server](operations.md#security).
It doesn't know your users. Don't let browsers and phones of customers talk to it: they talk to your own program.

**On its own,** it can only be reached from the computer that it runs on, and it takes care of the browser there. Any
web page that you have open can try to send requests to your own computer. So it only answers to an address in numbers or
to `localhost`, never to another web page, and never through a proxy that says it is one. Other programs on the computer
can use it, and so can its other users.

**For others to reach it,** it needs a token, and doesn't start without one:

```sh
openssl rand -hex 32 > web.token && chmod 600 web.token
tiger-blood web 127.0.0.1:7171 --listen 10.0.0.9:7180 --token-file web.token
```

Every request must then bring it, as `Authorization: Bearer` and the token. The dashboard asks for it, and forgets it
when you close the tab.

**It has no encryption.** The token and everything else can be read on the way. Put a proxy with HTTPS in front, such as
Caddy or nginx, or use a VPN such as WireGuard.

**Always use a token behind a proxy,** also when both are on one computer. Without `X-Forwarded-For` or another sign of
a proxy, it can't tell that requests come from elsewhere, and nginx sends none unless you tell it to.

**To look and not touch,** add `--read-only`: nobody can create anything through it, with or without the token. You can
run two, one for your programs and one for reading, with a token each.

Servers can't be added or removed through the web API.

## A first payment

```sh
curl http://127.0.0.1:7180/v1/accounts -H 'Content-Type: application/json' -d '[
  {"id": "1", "ledger": 840, "code": 1},
  {"id": "2", "ledger": 840, "code": 2, "flags": ["debits_must_not_exceed_credits"]}
]'
curl http://127.0.0.1:7180/v1/transfers -H 'Content-Type: application/json' -d '
  {"id": "100", "debit_account_id": "1", "credit_account_id": "2", "amount": "5000", "ledger": 840, "code": 1}
'
curl http://127.0.0.1:7180/v1/accounts/2
```

The last one answers, without the line breaks:

```json
{
  "id": "2",
  "debits_pending": "0",
  "debits_posted": "0",
  "credits_pending": "0",
  "credits_posted": "5000",
  "user_data_128": "0",
  "user_data_64": "0",
  "user_data_32": 0,
  "ledger": 840,
  "code": 2,
  "flags": ["debits_must_not_exceed_credits"],
  "timestamp": "1798821296123456789"
}
```

## How JSON looks

The fields and flags are those of the [reference](reference.md#accounts), with the same names.

- **Large numbers are text.** JavaScript and many others round numbers above 9,007,199,254,740,991. So ids, amounts,
  balances, timestamps, `user_data_128` and `user_data_64` come as text. `ledger`, `code`, `timeout` and `user_data_32`
  come as numbers.
- **You can send either,** but a large number that is not in quotes is refused, because it may have been rounded.
- **Flags** are a list of names, such as `["pending", "linked"]`.
- **Leave out** what you don't need. An account must have an `id`, and a transfer an `id` and an `amount`. A transfer
  with `void_pending` needs no amount. One with `post_pending` posts everything that was held when you leave it out.
- **Mistakes are refused.** When one field is misspelled or makes no sense, the answer is 400, and nothing of the
  request was done.

An id is a number of up to 128 bits. A UUID is one too. In JavaScript:

```javascript
const toId = (uuid) => BigInt(`0x${uuid.replaceAll('-', '')}`).toString()
```

Ids that grow over time, such as UUIDs of version 7, [keep a large ledger fast](operations.md#memory-and-disk).

## Creating

| | |
|---|---|
| `POST /v1/accounts` | One account, or a list of up to 8190 |
| `POST /v1/transfers` | One transfer, or a list of up to 8190 |

The answer has a result for each, in the same order. The [reference](reference.md#results-for-transfers) explains every
status.

```json
{"results": [{"id": "100", "status": "Created", "timestamp": "1798821296123456789"}]}
```

**The answer is 200 only when everything you sent is there now:** each is `Created`, or `Exists` from before. When any of
them was refused, it is 422. Then look at each result, because the others may have been created. To make transfers
succeed or fail together, [link them](reference.md#linked-events).

**When you don't get an answer, or a 503, send the same again, with the same ids.** What was done answers `Exists`, and is
not done twice. So choose the id and save it before you send. A new id for each try can pay twice.

Requests that arrive at the same time go to the ledger together. Still, one request with many transfers is much faster
than many requests with one.

## Reading

| | |
|---|---|
| `GET /v1/accounts/{id}` | One account with its balances |
| `GET /v1/accounts/{id}/transfers` | Its transfers, newest first. `limit`, `before` |
| `GET /v1/accounts/{id}/balances` | Its past balances, if it has the flag `history`. `limit`, `reversed`, `timestamp_min`, `timestamp_max` |
| `GET /v1/transfers/{id}` | One transfer |
| `GET /v1/accounts` | Accounts that fit, oldest first |
| `GET /v1/transfers` | Transfers that fit, oldest first |

The last two take any of these, and find what fits all of them:

| | |
|---|---|
| `user_data_128`, `user_data_64`, `user_data_32` | Your own numbers. These are indexed, so the search is fast |
| `ledger`, `code` | Without one of the above, all rows of the time are read |
| `timestamp_min`, `timestamp_max` | From and until when |
| `limit` | How many, 1 to 1000. 100 when left out |
| `reversed` | `true` for newest first |

A time is a day such as `2027-01-31`, which counts as a whole, a time such as `2027-01-31T12:00:00Z`, or nanoseconds
since 1970. Days begin at midnight UTC.

```sh
curl 'http://127.0.0.1:7180/v1/transfers?user_data_64=20270042&timestamp_min=2027-01-01&limit=10'
```

```json
{"transfers": [], "next": null}
```

**`next` is the address of the rest,** or `null` at the end. Follow it until it is `null`. A search can look at only so
many rows at a time, so an answer may have few rows or none and still have a `next`.

A transfer with the flag `pending` also says what became of it, as `pending_status`: `Pending`, `Posted`, `Voided` or
`Expired`.

## Following changes

`GET /v1/changes` lists [everything that happened](reference.md#changes), oldest first, with the balances after it. It
takes `limit`, and `after`, a time.

Here `next` is never `null`. When nothing is new, the list is empty and `next` stays the same: wait a moment, and ask for
it again. Save `next` together with what you did with the changes, and you miss nothing and do nothing twice, also after
your program was restarted.

## Status and health

`GET /v1/status` says how each server is, as of at most a second or two ago:

```json
{
  "ok": true,
  "servers": [
    {
      "server": 0, "address": "127.0.0.1:7171", "answers": true, "role": "leader", "leader": 0, "term": 1, "log": 248,
      "lag": 0, "accounts": 10000, "transfers": 2000000, "clients": 1, "requests": 248, "refused": 0, "batches": 247,
      "events": 2010000, "uptime_ms": 86400000, "busy_ms": 1200
    }
  ]
}
```

It answers 200 when a server leads and 503 when none does, so it works as a health check. `role` is `leader`, `follower`,
`candidate`, `joining`, `healing` or `removed`. A server that doesn't answer has only its address and number. A server
on its own is its own leader.

With a token, the health check has to bring it too.

## Errors

An error has a sentence that says what to change: `{"error": "transfer 1: there is no field \"ammount\" to set"}`.

| | |
|---|---|
| 400 | The request makes no sense. Nothing was done |
| 401 | The token is missing or wrong |
| 403 | It may not be asked this way: see [security](#security), or it was started with `--read-only` |
| 404 | There is no such account, transfer or address |
| 405, 415 | The wrong method, or `Content-Type: application/json` is missing |
| 408, 411, 413, 431 | The request came too slowly, without its length, or is too large |
| 422 | Not everything was created. The results say what was |
| 500 | The ledger found damage on its disk. See [when something is wrong](operations.md#when-something-is-wrong) |
| 502 | The server and this program don't understand each other. Are they of the same version? |
| 503 | The ledger doesn't answer, or can't take more. Send the same again, with the same ids |

## Options and limits

| Option | Default | |
|---|---|---|
| `--listen` | `127.0.0.1:7180` | Address and port |
| `--token-file` | | A file with one line of 16 characters or more, without spaces |
| `--read-only` | | Nothing can be created |

It keeps nothing itself, so you can stop and start it at any time, and run several for one ledger. It may run anywhere
that reaches the servers. [Running it as a service](operations.md#the-web-api-as-a-service) has the file for systemd.

- At most 256 connections. When all are taken, the one that was quiet for longest makes way.
- At most 6 MiB for a request, which is room for 8190 transfers with every field set.
- It works on one thing at a time. When the ledger doesn't answer, as during an election, requests wait up to 5 seconds
  and then get a 503.
- HTTP/1.1 and nothing newer, without chunked requests. Proxies, browsers and every common library do that by
  themselves.
- **Speed,** on the machine of the [README](../README.md#speed), with the server, the web API and a Node.js program on it:
  24,000 payments a second with 200 requests under way, each with one payment, and 340,000 in lists of 8190. Through the
  Node.js client it is 88,000 for single payments.

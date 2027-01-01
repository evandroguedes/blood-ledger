# Protocol

How programs talk to the server. You only need this to write a client in another language: there are clients for
[Blood](../net/client.blood) and [Node.js](../clients/node/index.js) already, and the second one is a good example of
300 lines.

A client opens a TCP connection and sends requests. The server answers each one, in the order they were sent. There is
no greeting, and a client doesn't need to wait for an answer before it sends the next request. All numbers are
little-endian.

## Frames

Requests and answers look the same: a header of 24 bytes, then a body.

| At | Size | Field |
|---:|---:|---|
| 0 | 4 | `BLG1` in ASCII |
| 4 | 2 | Operation. An answer repeats it |
| 6 | 2 | Status. 0 in a request |
| 8 | 8 | Request id: any number you like except 0. The answer repeats it |
| 16 | 4 | Length of the body in bytes, at most 1,048,320 |
| 20 | 4 | CRC-32 of the first 20 bytes followed by the body: the common one, as in zlib, gzip and PNG |

## Operations

| Number | Operation | Request body | Answer body |
|---:|---|---|---|
| 1 | Create accounts | 0 to 8190 [accounts](#account) | A [result](#result) for each, in order |
| 2 | Create transfers | 0 to 8190 [transfers](#transfer) | A [result](#result) for each, in order |
| 3 | Look up accounts | 0 to 8190 ids of 16 bytes | The accounts that exist, in the same order |
| 4 | Look up transfers | 0 to 8190 ids of 16 bytes | The transfers that exist, in the same order |
| 5 | Transfers of an account | Account id (16), `before` (8), limit (8) | Transfers, newest first. `before` is a timestamp, or 0 to start with the newest |
| 6 | Pending statuses | 0 to 8190 ids of 16 bytes | 4 bytes for each: 0 no such transfer, 1 never pending, 2 pending, 3 posted, 4 voided, 5 expired |
| 7 | List accounts | How many to skip (8), limit (8) | Accounts, in the order they were created |
| 8 | Statistics | Nothing | [Totals](#totals) |
| 9 | Servers of the cluster | Nothing | The [servers](#servers) |
| 10 | Add a server | Its address as text | The [servers](#servers), once the change is committed |
| 11 | Remove a server | Its number (8) | The [servers](#servers), once the change is committed |

A limit above 8190 counts as 8190.

## Status

| Number | Status | What to do |
|---:|---|---|
| 0 | Ok | |
| 1 | Bad frame. The request id in the answer is 0, and the server hangs up | Fix the client, or connect again if the network damaged it |
| 2 | Bad request: no such operation, or a body of the wrong length | Fix the client |
| 3 | Too many clients. The request id is 0, and the server hangs up | Connect later, or raise `--max-clients` |
| 4 | The ledger is full | |
| 5 | The disk failed, most likely because it is full. Nothing was created | Make room, then send it again |
| 6 | Data needed for the answer is damaged on disk | See [operations](operations.md#when-something-is-wrong) |
| 7 | Not the leader of its cluster. The body is the leader's address as text, such as `10.0.0.2:7171`, or empty when this server knows of none | [Ask the leader](#a-cluster) |
| 8 | The servers can't be changed in this way | See [changing the servers](operations.md#changing-the-servers) |

When the status is not 0 or 7, the body is empty. Refused events are not an error: the status is 0, and the
[results](#result) say what happened to each.

## When the connection breaks

If the connection breaks before the answer arrives, the client can't know whether the server ran the request. Connect
again and send the same request again. Creating the same event twice has no effect: what was saved the first time
answers `Exists`. Wait a little longer after every failed attempt.

## A cluster

A client of a cluster knows the addresses of all its servers. Only the leader runs requests. Every other server
answers them with status 7, except statistics, which each server answers about itself.

- On status 7 with an address, connect to that one and send the request again, also when it is none of yours: servers
  can be added. Without an address, try the next of yours after a short pause: an election takes a second or two.
- A client that runs for long should ask for the [servers](#servers) now and then, in case all those that it knows are
  exchanged for others.
- When a server does not answer within a few seconds, try the next one. It may be cut off from the others.
- A request that was sent to a leader which then stopped may or may not have run. Send it again, as
  [above](#when-the-connection-breaks).

## Records

Accounts and transfers take 128 bytes and have the same layout as TigerBeetle's.

### Account

| At | Size | Field |
|---:|---:|---|
| 0 | 16 | `id` |
| 16 | 16 | `debits_pending` |
| 32 | 16 | `debits_posted` |
| 48 | 16 | `credits_pending` |
| 64 | 16 | `credits_posted` |
| 80 | 16 | `user_data_128` |
| 96 | 8 | `user_data_64` |
| 104 | 4 | `user_data_32` |
| 108 | 4 | Zero |
| 112 | 4 | `ledger` |
| 116 | 2 | `code` |
| 118 | 2 | Flags: 1 `linked`, 2 `debits_must_not_exceed_credits`, 4 `credits_must_not_exceed_debits`, 32 `closed` |
| 120 | 8 | `timestamp` |

### Transfer

| At | Size | Field |
|---:|---:|---|
| 0 | 16 | `id` |
| 16 | 16 | `debit_account_id` |
| 32 | 16 | `credit_account_id` |
| 48 | 16 | `amount` |
| 64 | 16 | `pending_id` |
| 80 | 16 | `user_data_128` |
| 96 | 8 | `user_data_64` |
| 104 | 4 | `user_data_32` |
| 108 | 4 | `timeout` |
| 112 | 4 | `ledger` |
| 116 | 2 | `code` |
| 118 | 2 | Flags: 1 `linked`, 2 `pending`, 4 `post_pending`, 8 `void_pending`, 16 `balancing_debit`, 32 `balancing_credit`, 64 `closing_debit`, 128 `closing_credit` |
| 120 | 8 | `timestamp` |

### Result

| At | Size | Field |
|---:|---:|---|
| 0 | 8 | `timestamp` |
| 8 | 4 | Status, see [transfers](reference.md#results-for-transfers) and [accounts](reference.md#results-for-accounts) |
| 12 | 4 | Zero |

### Totals

Sixteen numbers of 8 bytes. A later version may add more at the end.

The first nine: accounts, transfers, clients connected now, nanoseconds since the server started, nanoseconds of those
it was busy, requests answered, requests refused, batches run, events in those batches.

Then seven about the cluster: how many servers it has (1 for a ledger on its own), which of them this is, its role (0
follows, 1 asks for votes, 2 leads, 3 has no vote and catches up, 4 gets data from the
others because its own was damaged, 5 was removed from the cluster), which server leads as far as it knows (all bits set
when it knows of none), the term, how many batches of the log it has run, and, for a leader, how many batches the
slowest follower is behind.

### Servers

The answer to operations 9 to 11: the cluster's number, the version of the list, and the number of the server that was
added or removed (all bits set for operation 9), of 8 bytes each. Then 128 bytes for each server:

| At | Size | Field |
|---:|---:|---|
| 0 | 8 | Its number |
| 8 | 8 | 1 when it has a vote, 0 while it catches up |
| 16 | 8 | The number for the next new server |
| 24 | 8 | Length of the address |
| 32 | 96 | The address as text, then zeros. Empty when the servers never changed and the leader does not know it |

## An example

A request with id 7 to look up account 1, and nothing else:

```text
424c4731 0300 0000 0700000000000000 10000000 b4ffb763   header
01000000000000000000000000000000                        account id
```

## Between the servers of a cluster

Servers use the same port and the same frames, with operations from 20 on. Each server connects to every other and
sends only on the connection that it made, so answers come back on another connection. A body is a row of numbers of
8 bytes, and may be up to 1,024 bytes longer than a client's. The request id is 0.

| Number | Message | Body |
|---:|---|---|
| 20 | Hello, first on a connection | Cluster number, sender, number of servers or 0 once they have changed, then the sender's address as text. A server that does not fit gets status 2 and is hung up on |
| 21 | Vote for me | Term, sender, term of its last frame, length of its log, 1 when it only asks whether it would win |
| 22 | Answer to 21 | Term, sender, the term that was asked about, 1 for yes, the 1 of the question |
| 23 | Append | Term, sender, sequence of the first frame, a checksum, how far the log is committed, round, flags, then frames as they are in the log. With flag 1 there are no frames, and the receiver checks that its log has that checksum just before that sequence. With flag 2 the log does not go back to where the receiver is |
| 24 | Answer to 23 | Term, sender, 1 when the log is the leader's up to `end` (2: it can't be; else: send from `end` on), `end`, the round of the question |
| 25 | Where is the cluster? From a newcomer | Term, sender, a number that marks the answers, the version of its list of servers, 1 when it knows already from which term on it may vote |
| 26 | Answer to 25 | Term, sender, the number, length of its log, 1 when it leads |
| 27 | Who has this page? | Term, sender, page (1 in the upper half for `transfers`), first and last sequence between which it should be as on the sender's disk |
| 28 | Answer to 27 | Term, sender, page, first and last sequence between which this copy did not change, then the page |
| 29 | Give me a piece of your ledger | Term, sender, a number for the whole attempt, a number for the question, kind, and three numbers and a list that depend on it: see [heal.blood](../net/heal.blood) |
| 30 | Answer to 29 | Term, sender, the two numbers, 1 when there is such a piece (0: begin again), then the piece |
| 31 | You were removed from the cluster | Term, sender |

The rules are in [replica.blood](../net/replica.blood), and [how it works](architecture.md#the-cluster) has an overview.

# How it works

For people who want to change the code, or to know what they trust their money to. Each part names its file, whose
first comment says more.

```text
 programs ──TCP──▶ net/server.blood ──▶ ledger/db.blood ──▶ ledger/state.blood   the rules
                         │                │    │                  │
              net/replica.blood           │    └──▶ checkpoint    ├─ pager.blood    pages in memory
                         │   log.blood ◀──┘         .blood        ├─ index.blood    find rows by id
       the other servers of a cluster                             ├─ tags.blood     and by user_data
                                                                  └─ expiry.blood   timeouts
                                                                        └─ runs.blood   sorted files
```

## One batch

1. **Log.** The whole batch is appended to the log with a checksum, and synced to disk. In [a cluster](#the-cluster)
   it goes to the other servers at the same time, and the next step waits until most of them have it on disk.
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
| `balances` | One row of 80 bytes for each past balance of an account with `history`, in the order of time |
| `run-N` | Sorted lists that find a row by id or by `user_data`, and pending transfers by the time they expire ([runs.blood](../ledger/runs.blood)) |
| `checkpoint` | The root: says which of all this counts ([checkpoint.blood](../ledger/checkpoint.blood)) |
| `lock` | Held by the program that has the ledger open |

`accounts`, `transfers` and `balances` are made of pages of 4 KiB. Every page ends in a checksum that also covers which
file and page it is, so a damaged or misplaced page is noticed when it is read ([pager.blood](../ledger/pager.blood)).

## Memory

A fixed number of pages is in memory, 256 MiB by default. When a page is needed and there is no room, the one not used
for longest goes, more or less (the clock algorithm).

Ids are the hard part: each new transfer must be compared with all earlier ids, and there may be billions. The newest
ids are in memory, with a hash table for those that did not simply grow. At each checkpoint they are sorted and
written to a run. Whenever there are four runs of one size, they are merged into one, so there are never many. Each
run has a Bloom filter, which rules out 99 of 100 ids that are not there by reading one page. And when ids grow over
time, as those of `new_id()` do, a new id is larger than everything in the runs, and nothing is read at all.

An account's history needs no index of its own. Each transfer remembers the previous transfer of both its accounts, so
the history is a list to walk along, newest first.

## Queries

Rows are in the order of their timestamps, so a time leads to a row by halving, and a range of time is a range of rows
([query.blood](../ledger/query.blood)). That is all that a query by time, `ledger` or `code` uses: it reads the rows
in between.

Every `user_data` field that is not 0 gets a **tag** ([tags.blood](../ledger/tags.blood)): a hash of the field and its
value, and the row. Tags are kept like ids, with the newest in memory and the rest in sorted runs. All rows with one
value are next to each other there, in the order of time. A query follows the tags of each field that it asks for, and
skips ahead to where the others are, until all agree on a row. Then it reads the row itself, so two values with the same
hash do no harm. Adding a tag to those in memory is only adding to a list. The table that finds them there is brought up
to date when a query needs it, so a program that only writes doesn't pay for it. At a checkpoint the tags are divided by
the first bits of their hashes, and each part is sorted on its own. Their runs have no Bloom filters, because a query
asks for a range of rows and not for one tag.

**Past balances** have a tag too, for their account. Each transfer also knows which ones it led to, which is how the
list of changes has the balances of that moment.

**Changes** need nothing of their own, because transfers never change and are in order. Only holds that expire are not
transfers, so they have a run, sorted by time, and the two are put together when somebody asks. Every expired hold has
its own timestamp for this. An imported transfer must be later than everything in the list, so nothing ever appears in
the middle of it.

A query does a limited amount of work at a time, and then says where to go on. So one that looks at a billion rows
doesn't hold up payments.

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

1. Read `checkpoint` and check it.
2. Sync the directory, in case the rename of that checkpoint is not on the disk yet. Then delete files that it doesn't
   mention: work that was not finished.
3. Copy its pages to their places again.
4. Run the batches in the log again.

If the log ends in the middle of a batch, the power went while it was written. Nobody was told that it was saved, so it
is dropped. Damage anywhere else is reported, and nothing is changed: see
[what can go wrong](operations.md#when-something-is-wrong). A server of a cluster [repairs it](#repair).

How long this takes depends on the log, never on the size of the ledger. It is usually
less than a second, and a few seconds at worst.

## The server

One thread waits for all connections at once. In each turn it reads what has arrived, runs all complete requests, and
sends the answers ([server.blood](../net/server.blood)).

A sync to disk takes about as long for one transfer as for thousands. While one is going on, requests from other
clients arrive, and the next batch takes all of them together. So with more clients, each sync does more work, and
nobody has to configure anything.

A client that sends more than it reads is not read from until it catches up, so it can't fill the server's memory.

## The web API

`tiger-blood web` is a program between HTTP and a server or cluster ([web/](../web)). It is a client like any other, so
nothing in the ledger had to change for it, and a mistake in it can't harm the files.

It has one thread and works in turns, like the server. In each turn it reads what has arrived, puts the transfers of all
requests that are complete into one batch, and answers them all. Transfers that one request left
[linked](reference.md#linked-events) without an end don't share a batch with what comes after, so no request can change
what another one does.

- **Reading HTTP** ([http.blood](../web/http.blood)) is strict: what two programs could understand in two ways is refused,
  because that is how requests are smuggled past a proxy.
- **Who may ask** ([api.blood](../web/api.blood)) is decided before the body is read.
- **Watching the servers** ([watch.blood](../net/watch.blood)) goes on beside everything else, once a second, without
  waiting for any of them. When no server has led for a few rounds, requests are refused at once.
- **The dashboard** ([page.blood](../web/page.blood)) is one page, one script and one style sheet, all part of the
  program. It uses the same addresses as everybody else, and puts what comes from the ledger into the page as text, never
  as HTML.

## The cluster

Several servers keep the same ledger by agreeing on one log. The rules of a batch depend on nothing but the ledger and
the batch, so servers that run the same log end with the same ledger ([replica.blood](../net/replica.blood)).

The servers agree by the rules of [Raft](https://raft.github.io/raft.pdf). TigerBeetle uses Viewstamped Replication,
which gives the same guarantees. Raft is the one with more explanations, more implementations and more known pitfalls
to test against, which matters for a small project.

- **Terms.** Time is cut into terms, and each term has at most one leader. A server that hears nothing from a leader
  for a while asks the others for their votes in a new term, and leads when more than half give theirs. A server
  gives one vote per term, writes it to disk before it answers, and only votes for a server whose log has all that
  its own has. A new leader therefore has every committed batch.
- **One batch.** The leader adds the batch to its log, sends it to the others, and syncs its own disk meanwhile. Once
  more than half of the servers have it synced, it is committed: the leader runs it and answers the client. Followers
  run it when the leader tells them how far the log is committed. Nothing runs before it is committed, so no server
  ever has to undo anything.
- **The same log everywhere.** Every frame of the log carries a checksum over itself and the checksum before it. Two
  logs with the same checksum at one place are the same up to there. A follower that finds a frame from a former
  leader in the way, which was never committed, drops it and takes the leader's.
- **A new leader** first adds a frame of its own term that does nothing. What former leaders left is committed
  together with that frame, never by counting copies alone: Raft's paper shows how that goes wrong.
- **Reading.** Only the leader answers, and only after more than half of the servers have confirmed that it still
  leads, with a message that was sent after the read arrived. A leader that was replaced without knowing can't answer
  with old balances that way.
- **Asking before disturbing.** A server asks whether it would win before it starts a term, and the others say no
  while they hear from a leader. A server that was cut off does not unseat a working leader when it comes back.
- **A leader that is cut off** gives up when more than half of the cluster does not answer for one election timeout.
- **Expiring holds** is a batch like any other: the leader adds it to the log when holds are due.
- **A newcomer under an old number** takes the place of a server whose disk is lost. Raft relies on what each server wrote down: its vote
  in a term, and the frames that it confirmed. A lost disk forgets both, and the paper does not say what to do then.
  Here the newcomer asks every other server for its term. Until all have answered it says nothing else. It then keeps
  out of every term up to the latest that any of them has seen, in which the server before it may have voted. And it
  has no vote until its log holds all that the leader of that term had when it answered, which includes whatever the
  server before it confirmed.

Each server keeps two things besides the ledger: the file `replica` with its place in the cluster, the list of servers,
the term and its vote, replaced in one step whenever they change and written twice in case of damage, and the batches in its log that are not committed yet. The servers
talk on the port that clients use. Each connects to every other and sends only on the connection that it made.

The leader takes one batch at a time, as a ledger on its own does. While it waits for the others, requests pile up and
go into the next batch together.

### Repair

Servers that ran the same log hold the same rows in the same places, so they can copy pages from each other
([heal.blood](../net/heal.blood), [repair.blood](../ledger/repair.blood)). Runs are different on each, because they
depend on when each took its checkpoints.

- **A damaged page** of `accounts`, `transfers` or `balances`: the server asks the others for it. They may be at another
  place in the log, where the page holds something else. So a copy comes with the range of the log in which it did not
  change, and is only taken when that overlaps with the range in which the damaged one did not. Until then the server
  runs nothing. A batch that meets a damaged page has changed nothing yet, and waits too: all pages are read before the
  first event runs.
- **Anything else, or too far behind:** the server takes over the leader's last checkpoint
  ([snapshot.blood](../ledger/snapshot.blood)). The leader pins it: pages that the next checkpoints overwrite are kept
  aside, and its runs and logs are not deleted. The server first asks for the checksums of the pages of these three
  files, then for the pages that it has not, and for all runs. What arrives becomes its own next checkpoint, put in
  force by the same rename as any other, so a crash on the way does no harm. Its log goes on meanwhile. So it still
  confirms frames, and its vote still counts.
- **When the log itself is damaged,** or the ledger does not open, the server has forgotten what it confirmed. It is then
  a newcomer, as above, but one that still knows its votes.
- **Searching.** Every server reads all its pages in turn, all the time and slowly, because damage that nobody meets
  could otherwise wait until the good copies are gone too.

One case looks like something else: when power fails, the last frame of the log may be half written, and is dropped
because nobody was told that it was saved. Damage that turns a whole sector of a confirmed last frame into zeros can't
be told from that. Zeros that the frame had anyway, or that follow it, prove nothing. A server that catches up writes many frames at once. It writes the header of the first one last,
after a sync of all the rest, so that power loss cannot leave a hole with whole frames behind it, which would look like
damage.

### Changing the servers

The list of servers is a frame in the log like any other ([roster.blood](../net/roster.blood)). This is the simpler way
of Raft's authors, with one server at a time:

- A list counts for a server as soon as it is in its log. If the frame is dropped again, the list before it counts.
- The next change has to wait until the last one is committed, and until the leader has committed something in its own
  term. Without this, two majorities could miss each other. (The first version of Raft's rule
  [forgot the second part](https://groups.google.com/g/raft-dev/c/t4xj6dJTP6E/m/d2D9LrWRza8J).)
- A new server has no vote. The leader sends it everything, and puts another list in the log that gives it a vote once it
  has all that is committed.
- A leader that removes itself leads until that is committed, without counting itself, and then stops.
- A server that was removed may not know it, and would ask for votes forever. The others tell it. Since a number is never
  used twice, they can't be wrong about it.

## Tests

`blood test` runs everything here in less than a minute, except what needs real servers, the documentation and the nonstop
run.

- **The rules**, one by one ([rules_tests.blood](../ledger/rules_tests.blood),
  [features_tests.blood](../ledger/features_tests.blood)).
- **Random batches** on two ledgers: one with as little memory as possible, frequent checkpoints and reopening, one that
  does none of it. They must agree on everything, and random queries must find what reading every row finds
  ([random_tests.blood](../ledger/random_tests.blood)).
- **Power loss** at every single write, sync and rename, on a simulated disk that loses or tears whatever was not
  synced. After each, the ledger must open and hold exactly the confirmed batches, or one more. The same with disks
  that are full or fail ([power_tests.blood](../ledger/power_tests.blood)).
- **Damage:** flipped bits anywhere in any file must be reported or harmless, never wrong data
  ([db_tests.blood](../ledger/db_tests.blood)).
- **The server** on a simulated network that delivers late, in pieces, and breaks connections, with power loss. The
  answers must be those of a ledger that ran one request after the other
  ([server_tests.blood](../net/server_tests.blood)).
- **Repair** on one ledger and its giver, with the power cut at every write
  ([repair_tests.blood](../ledger/repair_tests.blood)).
- **A cluster** of three to six replicas, on a network that the test owns: it delays, loses, repeats and reorders
  messages, and cuts servers off. Servers crash, lose their power in the middle of a write, one at a time or all
  together, and come back. Their disks fill up, fail, are damaged or taken away. Their clocks are wrong or stand still.
  In half of the tests servers are added and removed as well. Whatever happens, no two servers may run different batches
  at the same place, no term may have two leaders, nothing confirmed may be lost, every read must see all that was
  confirmed before it, and in the end all servers must hold the same ledger
  ([world_tests.blood](../net/world_tests.blood)). Other tests check the rules one by one, with messages made by hand
  ([replica_tests.blood](../net/replica_tests.blood)).
- **The book:** the clients of these clusters send every kind of transfer, and each answer, balance, past balance and
  change must be what a second, much simpler program says, which has only the form of the records in common with the
  ledger ([book_tests.blood](../net/book_tests.blood)).
- **Whole servers** in a cluster, with their connections, queues and clients, on a simulated network and with
  simulated power cuts ([fleet_tests.blood](../net/fleet_tests.blood)).
- **The real thing:** the Node.js tests kill a running server again and again while clients pay. Every payment must
  arrive exactly once ([client.test.js](../clients/node/client.test.js)). The same with a cluster of three, whose
  leader is killed each time, with servers that are replaced by new ones, and with files that are damaged between runs
  ([cluster.test.js](../clients/node/cluster.test.js)). The tests of the [Python](../clients/python/tests) and
  [Go](../clients/go) clients do so too, freeze leaders instead of killing them, and play servers that send damaged
  answers or none.
- **The web API** reads requests that are cut, mixed up or broken on purpose, and turns away every kind of web page and
  proxy that should not get in ([http_tests.blood](../web/http_tests.blood), [api_tests.blood](../web/api_tests.blood)). In
  front of real servers, payments must arrive exactly once while the leader is killed
  ([web.test.js](../clients/node/web.test.js)). The dashboard has no automatic tests: it was checked by hand in a
  browser.
- **The version before:** a ledger that it made opens, with everything in it
  ([client.test.js](../clients/node/client.test.js)).
- **The documentation:** every example in [the recipes](recipes.md) and on the pages of the clients runs
  ([docs.test.js](../clients/node/docs.test.js)).
- **Nonstop:** GitHub runs the random tests around the clock, always with new cases
  ([nonstop.yml](../.github/workflows/nonstop.yml)). A case that fails opens an issue with the command that repeats it.
  GitHub stops this when nothing was committed for 60 days. The Actions page starts it again.

The random tests run a few cases each time. For more, choose how many: `blood test ledger/power_tests.blood --seeds
0:1000`. Or do what GitHub does, here for an hour on all processors: `sh tests/nonstop.sh 60`. A failure prints the
command that repeats it. With the same seed, the same things happen again, to the byte. For a cluster, this tells them as
a story, of who led, what broke, and what the servers said about it:

```sh
sh tests/story.sh net/world_tests.blood 'whatever fails' 40255
```

To know that these tests find mistakes, 28 bugs were planted one at a time, such as a missing sync or a page written
too early. The tests found 27. The last one, a sync of the directory that some file systems need, makes no difference
on the simulated disk.

The same was done for the cluster: 39 bugs in its rules, such as a vote that is not written down, a leader that counts
answers from an earlier term, or a newcomer that votes too early. The tests found 38. The last one changes nothing,
because a leader takes one batch at a time.

And for the tests of whole servers and with power cuts: 26 bugs, such as an answer that overtakes the one before, or a
payment that takes more than was reserved. 24 were found within minutes, and one only among thousands of cases, which is
what the nonstop run is for. Not found was a server that keeps the old connection of another one that has connected
again.

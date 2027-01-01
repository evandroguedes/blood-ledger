# Running it

- [Before you use it for real money](#before-you-use-it-for-real-money)
- [Starting the server](#starting-the-server)
- [A cluster](#a-cluster)
- [Security](#security)
- [Memory and disk](#memory-and-disk)
- [Backups](#backups)
- [Watching it](#watching-it)
- [Checking a ledger](#checking-a-ledger)
- [Upgrading](#upgrading)
- [When something is wrong](#when-something-is-wrong)

## Before you use it for real money

- Blood itself is pre-alpha. A bug in the compiler or its library can break this ledger in ways its tests don't show.
  Until Blood is stable, keep a second record of anything that matters.
- One server on its own has no replica. When its machine is down, so is the ledger. When its disk is lost, you go back
  to your last backup. [A cluster](#a-cluster) survives both.
- It is new and nobody has run it for long. The cluster is its newest part.

## Starting the server

Build it for the machine it will run on, with Blood 0.0.28 and Clang 16 or newer:

```sh
blood build tiger_blood.main --release -o tiger-blood
sudo install tiger-blood /usr/local/bin/
tiger-blood serve /var/lib/tiger-blood/main
```

| Option | Default | |
|---|---|---|
| `--listen` | `127.0.0.1:7171` | Address and port. Read [security](#security) before you change it |
| `--cache` | `1024` | Memory for data pages, in MiB |
| `--max-clients` | `128` | Connections at a time. When all are taken, one that was quiet for a minute makes way for a new one. The other servers of a cluster have places of their own on top |

The directory is created if it doesn't exist. Only one program can have a ledger open; a second one is refused.

To run it as a service, make a user for it with `sudo useradd --system tiger-blood`, and save this as
`/etc/systemd/system/tiger-blood.service`:

```ini
[Unit]
Description=tiger-blood
After=network.target

[Service]
ExecStart=/usr/local/bin/tiger-blood serve /var/lib/tiger-blood/main
Restart=always
RestartSec=1
User=tiger-blood
StateDirectory=tiger-blood
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

Then `sudo systemctl enable --now tiger-blood` starts it, now and after every boot.

`systemctl stop` and Ctrl-C make it finish what it has received, take a checkpoint and exit. Killing it is safe too: it
only takes a little longer to start. Clients connect again by themselves and repeat what was not answered.

`Restart=always` matters. When the disk fails in a way that leaves the server unsure, it exits instead of guessing, and
the next start continues from what is safe on disk.

### The web API as a service

[The web API and the dashboard](web.md) are a program of their own, `tiger-blood web`. Read its
[security](web.md#security) first. Make a token that only the service can read:

```sh
sudo mkdir -p /etc/tiger-blood
openssl rand -hex 32 | sudo install -m 640 -g tiger-blood /dev/stdin /etc/tiger-blood/web.token
```

Save this as `/etc/systemd/system/tiger-blood-web.service`, with the addresses of all servers if there is a cluster:

```ini
[Unit]
Description=tiger-blood web API
After=network.target

[Service]
ExecStart=/usr/local/bin/tiger-blood web 127.0.0.1:7171 --token-file /etc/tiger-blood/web.token
Restart=always
RestartSec=1
User=tiger-blood
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

It starts without the ledger too, and waits for it.

## A cluster

Three servers on three machines keep the same ledger. One of them leads and the others follow. A batch is confirmed
once two of the three have it synced to disk, so the cluster goes on when any one machine is lost, and no confirmed
transfer is lost with it. Five servers survive the loss of two.

The servers agree by the rules of [Raft](https://raft.github.io/). [How it works](architecture.md#the-cluster) says
more.

### Setting one up

On each machine, once, with its own number from 0:

```sh
tiger-blood format /var/lib/tiger-blood/main --replica 0 --replicas 3
```

Then start each with the addresses of all of them, in the order of their numbers. The line is the same on every
machine:

```sh
tiger-blood serve /var/lib/tiger-blood/main --cluster 10.0.0.1:7171,10.0.0.2:7171,10.0.0.3:7171
```

| Option | Default | |
|---|---|---|
| `--cluster` | | The addresses of all servers, until they [change](#changing-the-servers). Each listens on its own, unless `--listen` says otherwise |
| `--election-timeout` | `1000` | Milliseconds without word from the leader before the others elect a new one. The same on every server. Raise it when the network between them is slow or uneven |
| `--keep-log` | `1024` | MiB of old log that a server keeps for others that fell behind |
| `format --cluster-id` | `0` | A number of your choice, the same on every server. Servers with different numbers refuse each other, which keeps a test cluster from joining the real one by mistake |

Programs and commands take all the addresses, with commas in between, and find the leader themselves:

```sh
tiger-blood status 10.0.0.1:7171,10.0.0.2:7171,10.0.0.3:7171
```

```text
SERVER        ADDRESS       ROLE  TERM  LOG  ACCOUNTS  TRANSFERS
     0  10.0.0.1:7171     leader     1  248     10000    2000000
     1  10.0.0.2:7171  follows 0     1  248     10000    2000000
     2  10.0.0.3:7171  follows 0     1  248     10000    2000000
```

**To make a cluster of a ledger that runs on its own:** stop its server, copy its directory to every machine, run
`format` on each copy, and start them. `format` keeps what a ledger holds.

Put the servers on separate machines with separate disks, close to each other: every batch waits for the second
fastest of them. The same machine and the same disk for all three protects against nothing.

### What happens when

| | |
|---|---|
| A follower stops | Nothing, for the programs. When it is back, it fetches what it missed from the leader |
| The leader stops | The others elect a new leader. With the default timeout, requests wait 1 to 2 seconds. Clients find the new leader and repeat what was not answered, so treat `Created` and `Exists` the same |
| Most servers are down, or cut off from each other | The rest confirm nothing and answer no read, because they can't know what the others do. Clients wait, and fail with `NoAnswer` after their timeout. When enough servers are back, the cluster goes on by itself. Nothing confirmed is lost |
| A server is cut off from the others | The same as if it had stopped. A leader that is cut off gives up, and never answers a read with old balances |
| A server crashes or loses power | It starts again with what was on its disk, and catches up |
| A disk returns damaged data | The server notices, and [repairs it](#when-a-disk-returns-damaged-data) from the others |

### Watching a cluster

Run `status` with all addresses, as above. Worth an alarm:

- A server **does not answer**, or **has no leader** for more than a few seconds. With one server of three down, the
  next failure stops the cluster, so bring it back soon.
- On the leader, `status` of its address alone shows the **slowest follower** and how many batches it is behind. A
  number that keeps growing means a follower that is down or too slow.
- The **log** numbers of the servers stay apart.
- A server **heals**, more than once: look at its disk.

Each server writes to standard error when it starts to lead or to follow, and when it gives up leading.

### Changing the servers

Servers can come and go while the cluster works and programs pay. On the machine of a new server, with a directory that
doesn't exist yet:

```sh
tiger-blood join /var/lib/tiger-blood/main --cluster 10.0.0.1:7171,10.0.0.2:7171,10.0.0.3:7171 --address 10.0.0.4:7171
tiger-blood serve /var/lib/tiger-blood/main
```

`--address` is where the others can reach it. It gets the next number that no server had before, fetches the whole
ledger from the leader, and then gets a vote. Until then `status` shows `catches up` for it, and it makes no difference
to the others. To remove a server, by the number that `status` shows:

```sh
tiger-blood remove 10.0.0.1:7171,10.0.0.2:7171,10.0.0.3:7171,10.0.0.4:7171 --server 0
```

Then stop it. It may be the leader: the others elect a new one within a second or two.

- **From the first change on, the cluster keeps the list of its servers itself.** `--cluster` is not needed any more
  to start a server, and is ignored. All servers must run a version that knows `join` before the first change.
- **Have 3, 5 or 7 servers.** An even number survives no more failures than one less. At most 16 are allowed.
- **To exchange a server that works,** let the new one join first, and remove the old one when the new one has its
  vote. **When a server is lost,** remove it first.
- The cluster refuses to remove a server when those that are left could not go on: when they would be fewer than two,
  or when too many of them don't answer.
- **A server that was removed can't come back** under its number. To use its machine again, delete its directory and
  let it join as a new server.
- **To move a server to another address,** exchange it: remove it, and let it join with a new directory.
- Clients learn of new servers while they run. Still, give your programs the new addresses, for their next start.

### When a disk returns damaged data

Servers of a cluster repair themselves. Every page on disk has a checksum, and each server reads its whole ledger again
and again in the background, a little at a time, so it also finds damage that no request would meet: 1 GB takes about
20 minutes with the default `--election-timeout`.

- **A damaged page** of accounts or transfers is replaced by a copy from another server. The server writes
  `mended the damage with a copy from another server`.
- **Damage elsewhere** makes the server take over the leader's ledger. It asks only for what it doesn't have. `status`
  shows `heals` meanwhile. A leader lets another one lead first.
- **A ledger that is too damaged to open,** or a damaged log: the server starts with an empty ledger, without a vote
  until it has caught up. What it had goes to the directory `damaged`, and is deleted once it is not needed any more.

A disk that returns damaged data once will do it again, so replace it soon. The repair needs a majority of servers
that are well. It can't help when the only copies of something are damaged.

### A server that was away for long

A server that comes back fetches the batches that it missed from the leader's log. The leader keeps `--keep-log` MiB
of old log for that, about 8 million transfers with the default. When a server has missed more, it takes over the
leader's ledger instead, of which it needs only the pages that changed. That goes by itself, while the cluster works.
Meanwhile the leader needs room on its disk for the log since then, and for the pages that change.

### When a disk is lost

Remove the server, and add a new one: see [changing the servers](#changing-the-servers). It can have the same machine
and address.

```sh
tiger-blood remove 10.0.0.1:7171,10.0.0.2:7171,10.0.0.3:7171 --server 2
# on the new machine
tiger-blood join /var/lib/tiger-blood/main --cluster 10.0.0.1:7171,10.0.0.2:7171 --address 10.0.0.3:7171
```

**Never start a server with an empty directory under its old number.** It has forgotten which votes it gave and which
batches it confirmed, so a confirmed batch could be lost.

There is another way for a cluster whose servers never changed, which keeps the numbers from 0 to 2. All the other
servers must be up for it:

```sh
tiger-blood replace /var/lib/tiger-blood/main --replica 2 --replicas 3
tiger-blood serve /var/lib/tiger-blood/main --cluster 10.0.0.1:7171,10.0.0.2:7171,10.0.0.3:7171
```

Instead of a new directory, `replace` also takes a copy of another server's, made while that server was stopped, and
then needs no `--replicas`. This saves the network from a large ledger.

### When most disks are lost

With two of three disks lost for good, the cluster stops, and new servers can't join: nobody is left who knows for sure
what was confirmed. What the lost servers confirmed between them last may be gone. To go on with what is left, start a
new cluster from the survivor. Stop everything, copy the surviving directory to every machine, and on each:

```sh
rm /var/lib/tiger-blood/main/replica
tiger-blood format /var/lib/tiger-blood/main --replica 0 --replicas 3     # its own number
```

Then compare with your own records, and send again what is missing: with the same ids, transfers that are there answer
`Exists`.

### Good to know

- **Clocks.** The leader's clock gives every transfer its timestamp and decides when a hold expires. Timestamps never
  go back, also when a new leader's clock is behind. But a hold expires early or late by as much as the leader's clock
  is off, so keep the machines' clocks in step with NTP or chrony.
- **Security.** Servers talk to each other on the port that clients use, without passwords. Whoever can connect can
  also add and remove servers, or pretend to be one. The cluster's number is no secret, it only prevents mistakes. Let the
  firewall admit only the servers and your own programs.
- **Backups still matter.** A cluster protects against a lost machine, not against a mistake in your program or a
  bug in this one: both reach every server. Stop a follower, copy its directory, and start it again.
- **Upgrading.** Stop all servers, replace the program on each, and start them. Servers of different versions may not
  understand each other, and [the new one may change the files](#upgrading) so that the old one can't read them.
- **Commands that open the directory** (`audit`, and the others when given a directory) work on a server that is
  stopped. `audit` shows the batches that this server had run when it stopped.

## Security

There are no passwords and no encryption. **Anyone who can connect can read everything and move money.** The same is
true for TigerBeetle, and the way to deal with it is the same: only let your own programs reach it.

- On one machine, keep the default. It can't be reached from outside.
- Between machines, listen on a private network address and let the firewall admit only the machines that need it. For
  encryption, use a VPN such as WireGuard, or a TLS tunnel.
- Never put it on the internet. Browsers and phones talk to your own program, which decides who may do what.

The [web API](web.md#security) can ask for a token. It protects what goes through the web API, not the server behind it.

The server doesn't know who your users are. Checking that Alice may only spend Alice's money is your program's job.

## Memory and disk

**Memory:** at most about 1.2 times `--cache` plus 100 MiB, however large the ledger is, plus up to 3 MiB for each
client that sends large batches. More cache helps when many different accounts are active. As a rule of thumb, all
accounts active in the same few minutes should fit: 1 GiB holds about 7 million.

**Speed** depends most on the ids. With ids that grow over time, as `new_id()` makes them, a ledger stays fast as it
grows. With random ids, such as UUIDs of version 4, every batch has to search all earlier ids, so it slows down as it
grows. `tiger-blood bench new-directory --random-ids` measures how much. The [README](../README.md#speed) has numbers
for ids that grow.

**Disk:** about 190 bytes per transfer and 165 per account, about 28 more for each `user_data` field that is not 0, and
110 for each past balance of an account with `history`, and up to 1 GB more for the log, checkpoints and merges.
While large runs are merged, up to 30 bytes more per transfer. A server of a cluster keeps up to `--keep-log` MiB of
old log on top, 1 GiB by default.

**What kind of disk:** use a local SSD with power loss protection (sold as data center or enterprise), or a cloud
volume. Each batch waits for one sync, so the disk's sync time decides how long a small payment takes. Disks for home
use are slower, and some confirm a sync before it is done. On Linux, use ext4 or XFS. Don't put the ledger on a network
file system.

## Backups

Any of these gives a good copy:

- **A snapshot of the volume** while the server runs: LVM, ZFS, or your cloud's disk snapshots. It must capture the
  whole directory at one moment. To the ledger it looks like a power loss, which it is built for.
- **A copy of the directory** while the server is stopped: `cp -r` or `rsync`.

Copying the files while the server runs does **not** work: they change during the copy and won't fit together.

Check each backup, on the copy: `tiger-blood audit /backup/main`. To restore, stop the server, put the copy in place of
the directory, and start it again. Transfers made after the backup are gone, so repeat them from your own records: with
the same ids, those that are there answer `Exists`.

## Watching it

`tiger-blood status 127.0.0.1:7171` asks the server for its totals and exits with an error when there is no answer, so
it works as a health check:

```text
        accounts    10000
       transfers  2000000
         clients        1
          up for      2 s
            busy     77 %
        requests      248
         refused        0
         batches      247
events per batch     8137
```

Programs get the same numbers with `stats()`, and over HTTP from [`/v1/status`](web.md#status-and-health). The
[dashboard](web.md#the-dashboard) draws them. Worth an alarm:

- **No answer** within a few seconds.
- **Busy** stays above 80%: the server is near its limit. Send larger batches first: that helps more than a faster
  machine.
- **Refused** grows: requests that make no sense, or a disk that fails. The server's output says which.
- **The disk** is 80% full.

Messages go to standard error, which systemd keeps for `journalctl -u tiger-blood`.

## Checking a ledger

```sh
tiger-blood audit /var/lib/tiger-blood/main
```

reads everything, and checks that every page is undamaged, every balance, now and in the past, is the sum of its
transfers, every account's list of transfers is complete, and every row can be found by its id and its `user_data`. The
server must be stopped, or use a copy. It checks about 300,000 transfers a second.

## Upgrading

Stop the server, replace the program, start it. Take a backup first.

The files carry a version number. A program that finds another version refuses to open the ledger and leaves it as it
is. This is version 3.

**From version 2,** which was the version until 2027-01-01, a ledger is brought up to date when it is opened for the
first time. That reads every row once to index its `user_data`. **There is no way back:** the program from before can't
open it any more, so keep the backup. In a cluster, stop all servers before you start the first new one: old and new
ones refuse each other. The [changes](reference.md#changes) of such a ledger go back to its beginning, but don't contain
the holds that had expired by then.

Ledgers of version 1 were single files, which this program can't read.

### Coming from blood-ledger

tiger-blood was called blood-ledger until 2026-12-31. The files on disk and the protocol are the same, so ledgers open
as they are, and old and new clients and servers understand each other. These names changed:

| | Before | Now |
|---|---|---|
| Program | `blood-ledger` | `tiger-blood` |
| What to build | `blood_ledger.main` | `tiger_blood.main` |
| Node.js package | `blood-ledger-client` | `tiger-blood-client` |

A service that already runs can keep its user, its directory and its own name: only the program in `ExecStart` has to
change. The library packages, `ledger` and `ledger_net`, and the repository's address keep their names.

## When something is wrong

| Message | What it means | What to do |
|---|---|---|
| `another program has this ledger open` | A server or another command is using the directory | Use the server's address instead of the directory |
| `this is not a ledger, or one of another version` | The directory has other files in it, or was made by another version | Check the path. Nothing was changed |
| `a batch could not be saved` | The disk was full when a batch was logged. The client got `DiskFailed`, and the server goes on | Make room |
| `...: No space left on device`, and the server stops | The disk was full when data was written. It will not start again until there is room | Make room and start it. Nothing confirmed is lost |
| `the ledger is damaged: file ... at byte ...` | The disk returned something else than what was written | See below |
| `the server does not answer` | It is not running, or can't be reached. In a cluster: most servers are down or can't reach each other | |
| `this ledger is a replica of a cluster: use the address of its servers` | A command was given the directory of a server of a cluster, to change it | Give it the cluster's addresses instead |
| `this ledger is server 1 of a cluster of 3: start it with --cluster and their 3 addresses` | `serve` without `--cluster` on such a directory | Add `--cluster` |
| `turned away a server that is not of this cluster` | A server with another cluster number or size, or with this server's own number, tried to connect | Check `--cluster` and what each directory was formatted as |
| `server 2 is too far behind for the log that is kept here` | It was away for longer than `--keep-log` covers | Nothing: it [takes over the whole ledger](#a-server-that-was-away-for-long) |
| `found damage in file ...` | The disk returned something else than what was written. The server repairs it from the others | Nothing now. Replace the disk if it happens again |
| `server 2 cannot take its old place` | It was made with `replace`, but the servers have changed since | [Remove it, and add a new one](#when-a-disk-is-lost) |
| `is no longer one of the cluster's servers` | It was removed | Stop it |
| `server 2 cannot be removed` | The others could not go on without it | Bring back those that don't answer first |
| `gives up leading: most of the cluster does not answer` | The leader lost touch with the others | Check the network. The cluster elects a leader when it can |

**Damage.** In a cluster, servers [repair each other](#when-a-disk-returns-damaged-data). A ledger on its own never
repairs or skips damaged data, because it can't know what was there. Stop the server, and
keep a copy of the directory. Then restore the last backup, on another disk, and repeat the transfers made since. If the
damage is in an old transfer that no one reads, the server may run for a long time before it notices, which is why it is
worth checking backups with `audit`.

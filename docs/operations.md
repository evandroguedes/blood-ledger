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
| `--max-clients` | `128` | Connections at a time. When all are taken, one that was quiet for a minute makes way for a new one |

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
| `--cluster` | | The addresses of all servers. Each listens on its own, unless `--listen` says otherwise |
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

### Watching a cluster

Run `status` with all addresses, as above. Worth an alarm:

- A server **does not answer**, or **has no leader** for more than a few seconds. With one server of three down, the
  next failure stops the cluster, so bring it back soon.
- On the leader, `status` of its address alone shows the **slowest follower** and how many batches it is behind. A
  number that keeps growing means a follower that is down or too slow.
- The **log** numbers of the servers stay apart.

Each server writes to standard error when it starts to lead or to follow, and when it gives up leading.

### A server that was away for long

A server that comes back fetches the batches that it missed from the leader's log. The leader keeps `--keep-log` MiB
of old log for that, about 8 million transfers with the default. When a server has missed more, the leader writes
`server 2 is too far behind for the log that is kept here`, and the server stays behind. Give it a copy by hand: follow
the next section, as if its disk were lost.

### Replacing a server whose disk is lost

A server that comes back without its disk has forgotten which votes it gave and which batches it confirmed. If it just
started again with an empty directory under its old number, a confirmed batch could be lost. So it must come back as a
newcomer, with `replace`:

```sh
# On the new machine, for the place of server 2. Either with nothing:
tiger-blood replace /var/lib/tiger-blood/main --replica 2 --replicas 3
# or, for a large ledger, with a copy of another server's directory, made while that server was stopped:
tiger-blood replace /var/lib/tiger-blood/main --replica 2

tiger-blood serve /var/lib/tiger-blood/main --cluster 10.0.0.1:7171,10.0.0.2:7171,10.0.0.9:7171
```

If the new machine has another address, start the other servers again with the new `--cluster` line, one after the
other. A server reads that line only when it starts.

- A newcomer with nothing fetches everything from the leader's log. That works while the leader still has its whole
  log, so for a young ledger. Otherwise start from a copy: stop a follower, copy its directory to the new machine, and
  start the follower again. In a cluster of three, requests wait while that follower is stopped.
- **All the other servers must be up** for a newcomer to join. Until it has caught up, `status` shows `catches up`
  for it, and it has no vote: a cluster of three then needs both other servers to go on.
- **Never start the old server again**, should its disk turn up after all. Two servers with the same number break the
  cluster.
- Replace one server at a time, and wait until it has caught up.

### When most disks are lost

With two of three disks lost for good, the cluster stops, and newcomers can't join: nobody is left who knows for sure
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
- **The servers are fixed.** A cluster can't grow from three to five, or lose a member, while it runs. To change it,
  stop your programs, wait until `status` shows the same log number for every server, and stop the servers. Then make
  a new cluster from one of the directories, with the two commands [above](#when-most-disks-are-lost).
- **Security.** Servers talk to each other on the port that clients use, without passwords. Whoever can connect can
  also pretend to be a server of the cluster. The cluster's number is no secret, it only prevents mistakes. Let the
  firewall admit only the servers and your own programs.
- **Backups still matter.** A cluster protects against a lost machine, not against a mistake in your program or a
  bug in this one: both reach every server. Stop a follower, copy its directory, and start it again.
- **Upgrading.** Stop all servers, replace the program on each, and start them. Servers of different versions may not
  understand each other.
- **Commands that open the directory** (`audit`, and the others when given a directory) work on a server that is
  stopped. `audit` shows the batches that this server had run when it stopped.

## Security

There are no passwords and no encryption. **Anyone who can connect can read everything and move money.** The same is
true for TigerBeetle, and the way to deal with it is the same: only let your own programs reach it.

- On one machine, keep the default. It can't be reached from outside.
- Between machines, listen on a private network address and let the firewall admit only the machines that need it. For
  encryption, use a VPN such as WireGuard, or a TLS tunnel.
- Never put it on the internet. Browsers and phones talk to your own program, which decides who may do what.

The server doesn't know who your users are. Checking that Alice may only spend Alice's money is your program's job.

## Memory and disk

**Memory:** at most about 1.2 times `--cache` plus 100 MiB, however large the ledger is, plus up to 3 MiB for each
client that sends large batches. More cache helps when many different accounts are active. As a rule of thumb, all
accounts active in the same few minutes should fit: 1 GiB holds about 7 million.

**Speed** depends most on the ids. With ids that grow over time, as `new_id()` makes them, a ledger stays fast as it
grows. With random ids, such as UUIDs of version 4, every batch has to search all earlier ids, so it slows down as it
grows. `tiger-blood bench new-directory --random-ids` measures how much. The [README](../README.md#speed) has numbers
for ids that grow.

**Disk:** about 190 bytes per transfer and 165 per account, and up to 1 GB more for the log, checkpoints and merges.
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

Programs get the same numbers with `stats()`. Worth an alarm:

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

reads everything, and checks that every page is undamaged, every balance is the sum of its transfers, every account's
list of transfers is complete, and every row can be found by its id. The server must be stopped, or use a copy. It
checks about 300,000 transfers a second.

## Upgrading

Stop the server, replace the program, start it. Take a backup first.

The files carry a version number. A program that finds another version refuses to open the ledger and leaves it as it
is. This is version 2. Ledgers of version 1 were single files, which this program can't read.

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
| `this ledger is server 1 of a cluster of 3: start it with --cluster ...` | `serve` without `--cluster` on such a directory | Add `--cluster` |
| `turned away a server that is not of this cluster` | A server with another cluster number or size, or with this server's own number, tried to connect | Check `--cluster` and what each directory was formatted as |
| `server 2 is too far behind for the log that is kept here` | It was away for longer than `--keep-log` covers | [Give it a copy](#a-server-that-was-away-for-long) |
| `gives up leading: most of the cluster does not answer` | The leader lost touch with the others | Check the network. The cluster elects a leader when it can |

**Damage.** The ledger never repairs or skips damaged data, because it can't know what was there. Stop the server, and
keep a copy of the directory. Then restore the last backup, on another disk, and repeat the transfers made since. If the
damage is in an old transfer that no one reads, the server may run for a long time before it notices, which is why it is
worth checking backups with `audit`.

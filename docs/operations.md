# Running it

- [Before you use it for real money](#before-you-use-it-for-real-money)
- [Starting the server](#starting-the-server)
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
- There is one server and no replica. When its machine is down, so is the ledger. When its disk is lost, you go back to
  your last backup.
- It is new and nobody has run it for long.

## Starting the server

Build it for the machine it will run on, with Blood 0.0.28 and Clang 16 or newer:

```sh
blood build blood_ledger.main --release -o blood-ledger
sudo install blood-ledger /usr/local/bin/
blood-ledger serve /var/lib/blood-ledger/main
```

| Option | Default | |
|---|---|---|
| `--listen` | `127.0.0.1:7171` | Address and port. Read [security](#security) before you change it |
| `--cache` | `1024` | Memory for data pages, in MiB |
| `--max-clients` | `128` | Connections at a time. When all are taken, one that was quiet for a minute makes way for a new one |

The directory is created if it doesn't exist. Only one program can have a ledger open; a second one is refused.

To run it as a service, make a user for it with `sudo useradd --system blood-ledger`, and save this as
`/etc/systemd/system/blood-ledger.service`:

```ini
[Unit]
Description=blood-ledger
After=network.target

[Service]
ExecStart=/usr/local/bin/blood-ledger serve /var/lib/blood-ledger/main
Restart=always
RestartSec=1
User=blood-ledger
StateDirectory=blood-ledger
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

Then `sudo systemctl enable --now blood-ledger` starts it, now and after every boot.

`systemctl stop` and Ctrl-C make it finish what it has received, take a checkpoint and exit. Killing it is safe too: it
only takes a little longer to start. Clients connect again by themselves and repeat what was not answered.

`Restart=always` matters. When the disk fails in a way that leaves the server unsure, it exits instead of guessing, and
the next start continues from what is safe on disk.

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
grows. `blood-ledger bench new-directory --random-ids` measures how much. The [README](../README.md#speed) has numbers
for ids that grow.

**Disk:** about 190 bytes per transfer and 165 per account, and up to 1 GB more for the log, checkpoints and merges.
While large runs are merged, up to 30 bytes more per transfer.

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

Check each backup, on the copy: `blood-ledger audit /backup/main`. To restore, stop the server, put the copy in place of
the directory, and start it again. Transfers made after the backup are gone, so repeat them from your own records: with
the same ids, those that are there answer `Exists`.

## Watching it

`blood-ledger status 127.0.0.1:7171` asks the server for its totals and exits with an error when there is no answer, so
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

Messages go to standard error, which systemd keeps for `journalctl -u blood-ledger`.

## Checking a ledger

```sh
blood-ledger audit /var/lib/blood-ledger/main
```

reads everything, and checks that every page is undamaged, every balance is the sum of its transfers, every account's
list of transfers is complete, and every row can be found by its id. The server must be stopped, or use a copy. It
checks about 300,000 transfers a second.

## Upgrading

Stop the server, replace the program, start it. Take a backup first.

The files carry a version number. A program that finds another version refuses to open the ledger and leaves it as it
is. This is version 2. Ledgers of version 1 were single files, which this program can't read.

## When something is wrong

| Message | What it means | What to do |
|---|---|---|
| `another program has this ledger open` | A server or another command is using the directory | Use the server's address instead of the directory |
| `this is not a ledger, or one of another version` | The directory has other files in it, or was made by another version | Check the path. Nothing was changed |
| `a batch could not be saved` | The disk was full when a batch was logged. The client got `DiskFailed`, and the server goes on | Make room |
| `...: No space left on device`, and the server stops | The disk was full when data was written. It will not start again until there is room | Make room and start it. Nothing confirmed is lost |
| `the ledger is damaged: file ... at byte ...` | The disk returned something else than what was written | See below |
| `the server does not answer` | It is not running, or can't be reached | |

**Damage.** The ledger never repairs or skips damaged data, because it can't know what was there. Stop the server, and
keep a copy of the directory. Then restore the last backup, on another disk, and repeat the transfers made since. If the
damage is in an old transfer that no one reads, the server may run for a long time before it notices, which is why it is
worth checking backups with `audit`.

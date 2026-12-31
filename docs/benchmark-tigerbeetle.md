# Compared with TigerBeetle

Both ledgers, on one machine, with the same transfers. Measured on 2026-12-31 with blood-ledger at `4a4e5b0` (Blood
0.0.28) and the official build of TigerBeetle 0.18.2.

| Workload | blood-ledger, transfers/s | TigerBeetle, transfers/s | Ratio |
|---|---:|---:|---:|
| 5 million transfers, one client, batches of 8189 | **928,000** | 494,000 | 1.9 |
| The same with four clients | **787,000** | 423,000 | 1.9 |
| 1 million single transfers, 200 under way at any time | **249,000** | 65,000 | 3.8 |
| 5 million transfers with random ids | **512,000** | 55,000 | 9.4 |
| 3 million transfers, a cluster of three servers | **383,000** | 254,000 | 1.5 |
| 40 million transfers, 1 million accounts | **289,000** | 118,000 | 2.5 |

These are medians of three runs, and the mean of two for the last row. **TigerBeetle does more work for each
transfer**, so read [what is not equal](#what-is-not-equal) before you quote a number.

Batch waits in milliseconds, for the same runs:

| Workload | blood-ledger: median, 99% within | TigerBeetle: median, 99% within |
|---|---:|---:|
| One client | 7.8, 22 | 14, 35 |
| Four clients | 40, 67 | 69, 139 |
| Single transfers | 0.7, 1.7 | 1.1, 47 |
| Random ids | 15, 30 | 153, 231 |
| Cluster of three | 21, 34 | 31, 54 |
| 40 million | 23, 133 | 68, **108** |

Size, measured the same way for both:

| | blood-ledger | TigerBeetle |
|---|---:|---:|
| Program file | 1.4 MB | 19.4 MB, with five releases in it; the code and constants of one are 3.6 MB |
| Most memory used by a server, 5 million transfers | 0.84 GB | 3.1 GB |
| Most memory used by a server, 40 million transfers | 1.17 GB | 3.1 GB |
| Disk after 40 million transfers | 7.6 GB | 36.7 GB |

Memory is the server's peak resident memory. TigerBeetle allocates all of its memory when it starts. blood-ledger's
grows until its cache is full, and it also uses the operating system's file cache, which is not in this number.

## What was equal

- **The machine:** a cloud virtual machine with 4 cores (Xeon, 2.3 GHz), 16 GB of memory and ext4. Only one ledger ran
  at a time, and they took turns at going first. The load generator and the servers shared the cores.
- **The load:** one [program](../bench/load.c) makes the same transfers in the same order for both. It uses
  TigerBeetle's own C client library for TigerBeetle, and blood-ledger's protocol over TCP for blood-ledger.
- **Durability:** both answer once a transfer is synced to disk: TigerBeetle writes with `O_DIRECT` and `O_DSYNC`,
  blood-ledger calls `fsync`. In the cluster, both wait for two of three servers.
- **Memory:** both had a cache of 1 GiB for data. The servers ran under one limit of 4 GiB, or 12 GiB for the cluster,
  that includes the operating system's file cache.
- **Processor features:** blood-ledger was built for `x86-64-v3`, not for this exact processor.
- **Correctness:** every result was checked, and at the end the accounts' totals had to add up to what was sent.

## What is not equal

- **TigerBeetle indexes more.** It keeps indexes over a transfer's accounts, amount, code, ledger and more, and a
  record of each balance change, so that it can answer queries that blood-ledger can't. This can't be turned off. It
  costs time and explains much of the disk use.
- **TigerBeetle protects against more.** For example, a server of a cluster repairs damaged data from the others.
  blood-ledger notices damage and stops.
- **TigerBeetle is ready for real money.** It has years of testing behind it. blood-ledger is new, and its language is
  pre-alpha.
- **The cluster ran on one machine.** Three servers and the client shared 4 cores and one disk. TigerBeetle uses more
  processor time, so this hurts it more. On three machines with a network between them, the result may differ.
- **This is a small virtual machine,** not the fast local disks and larger memory that TigerBeetle recommends. We have
  not measured on such a machine.
- **Transfers were simple:** accounts chosen evenly, no limits, no holds, and no queries at the same time.
- **We made this,** and we made one of the two. Please run it yourself.

As a check on the load generator, TigerBeetle's own `tigerbeetle benchmark` was run on this machine with one client,
evenly chosen accounts and a 1 GiB cache. It accepted 298,000 transfers a second with sequential ids (it fills in more
fields, which are indexed too) and 58,000 with random ids. So the load generator does not make TigerBeetle look slow.

## Every run

System, servers, what was run (clients, accounts, transfers, batch, requests under way, ids), transfers a second,
seconds, median, 99% and slowest wait in ms, peak memory of all servers in MiB, processor seconds of the servers, and
disk in MiB.

```text
blood	1	1 10000 5000000 8189 1 growing	935730	5.343	7.789	25.066	42.421	844	4.33	999
tb	1	1 10000 5000000 8189 1 growing	493618	10.129	14.603	34.606	39.725	3100	11.68	6019
tb	1	1 10000 5000000 8189 1 growing	497052	10.059	13.662	34.471	40.243	3100	11.61	6019
blood	1	1 10000 5000000 8189 1 growing	928361	5.386	7.942	19.391	29.160	844	4.34	997
blood	1	1 10000 5000000 8189 1 growing	926862	5.395	7.707	21.719	34.512	844	4.45	996
tb	1	1 10000 5000000 8189 1 growing	452976	11.038	14.397	40.437	44.650	3100	12.46	6019
blood	1	4 10000 5000000 8189 1 growing	786838	6.355	40.052	63.401	100.969	844	5.37	930
tb	1	4 10000 5000000 8189 1 growing	422994	11.821	68.844	135.441	142.712	3100	13.74	6006
tb	1	4 10000 5000000 8189 1 growing	460342	10.861	63.466	138.822	145.465	3100	12.78	6006
blood	1	4 10000 5000000 8189 1 growing	810226	6.171	39.301	66.742	71.668	844	5.37	931
blood	1	4 10000 5000000 8189 1 growing	768960	6.502	42.088	66.942	91.375	844	5.55	931
tb	1	4 10000 5000000 8189 1 growing	409454	12.211	71.358	145.612	153.037	3100	14.42	6006
blood	1	1 10000 1000000 1 200 growing	206479	4.843	0.782	2.375	19.882	219	2.77	206
tb	1	1 10000 1000000 1 200 growing	65173	15.344	1.119	47.249	81.911	3100	14.68	1751
tb	1	1 10000 1000000 1 200 growing	63426	15.766	1.149	48.632	88.022	3100	14.78	1751
blood	1	1 10000 1000000 1 200 growing	249032	4.016	0.667	1.668	19.304	217	2.3	206
blood	1	1 10000 1000000 1 200 growing	282171	3.544	0.566	1.708	18.006	218	2.13	206
tb	1	1 10000 1000000 1 200 growing	72263	13.838	0.992	43.184	70.100	3100	13.59	1752
blood	1	1 10000 5000000 8189 1 random	606242	8.248	12.625	28.325	79.813	1019	7.1	992
tb	1	1 10000 5000000 8189 1 random	61635	81.122	128.474	219.475	227.718	3100	82.25	6809
tb	1	1 10000 5000000 8189 1 random	51919	96.304	159.560	248.490	259.138	3100	97.96	6809
blood	1	1 10000 5000000 8189 1 random	511894	9.768	15.111	31.052	52.027	1019	8.74	998
blood	1	1 10000 5000000 8189 1 random	489298	10.219	15.865	30.349	39.705	1019	9.16	994
tb	1	1 10000 5000000 8189 1 random	54508	91.730	152.610	230.583	275.731	3100	93.36	6809
blood	3	1 10000 3000000 8189 1 growing	371727	8.070	21.174	34.472	46.887	1592	11.39	2740
tb	3	1 10000 3000000 8189 1 growing	254847	11.772	30.706	53.940	61.997	9336	29.44	10597
tb	3	1 10000 3000000 8189 1 growing	251993	11.905	31.401	51.173	52.572	9336	30.3	10600
blood	3	1 10000 3000000 8189 1 growing	382917	7.835	20.564	39.782	41.102	1599	11.18	2740
blood	3	1 10000 3000000 8189 1 growing	399725	7.505	19.829	33.585	34.510	1594	10.73	2744
tb	3	1 10000 3000000 8189 1 growing	254104	11.806	30.701	60.047	68.173	9336	29.08	10620
blood	1	1 1000000 40000000 8189 1 growing	318374	125.639	20.692	120.403	177.658	1170	111.02	7558
tb	1	1 1000000 40000000 8189 1 growing	119652	334.304	66.373	105.627	228.274	3100	326.15	36663
tb	1	1 1000000 40000000 8189 1 growing	115792	345.448	68.875	110.850	405.033	3100	337.97	36663
blood	1	1 1000000 40000000 8189 1 growing	258915	154.491	25.710	145.379	211.460	1170	137.22	7664
```

## Run it yourself

You need Linux on x86-64, Clang, `libdeflate-dev`, and from TigerBeetle 0.18.2: the program from its
[releases](https://github.com/tigerbeetle/tigerbeetle/releases/tag/0.18.2), `src/clients/c/tb_client.h` from its source,
and `libtb_client.so` from its Python package (`pip download --no-deps tigerbeetle==0.18.2`, then unzip it).

```sh
BLOOD_CPU=x86-64-v3 blood build blood_ledger.main --release -o blood-ledger
clang -O2 -march=native -I DIRECTORY_OF_THE_HEADER bench/load.c -o load \
    DIRECTORY_OF_THE_LIBRARY/libtb_client.so -Wl,-rpath,DIRECTORY_OF_THE_LIBRARY -ldeflate -lpthread

# Repeats, servers, clients, accounts, transfers, batch, requests under way, ids:
BLOOD=./blood-ledger TB=./tigerbeetle LOAD=./load bench/run.sh new-directory 3 1 1 10000 5000000 8189 1 growing
```

The first line of the table takes about a minute and 7 GB of disk, and the last about 15 minutes and 40 GB.

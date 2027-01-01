# Compared with TigerBeetle

Both ledgers, on one machine, with the same transfers. Measured on 2026-12-31 with tiger-blood at `4a4e5b0` (Blood
0.0.28) and the official build of TigerBeetle 0.18.2.

| Workload | tiger-blood, transfers/s | TigerBeetle, transfers/s | Ratio |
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

| Workload | tiger-blood: median, 99% within | TigerBeetle: median, 99% within |
|---|---:|---:|
| One client | 7.8, 22 | 14, 35 |
| Four clients | 40, 67 | 69, 139 |
| Single transfers | 0.7, 1.7 | 1.1, 47 |
| Random ids | 15, 30 | 153, 231 |
| Cluster of three | 21, 34 | 31, 54 |
| 40 million | 23, 133 | 68, **108** |

Size, measured the same way for both:

| | tiger-blood | TigerBeetle |
|---|---:|---:|
| Program file | 1.4 MB | 19.4 MB, with five releases in it; the code and constants of one are 3.6 MB |
| Most memory used by a server, 5 million transfers | 0.84 GB | 3.1 GB |
| Most memory used by a server, 40 million transfers | 1.17 GB | 3.1 GB |
| Disk after 40 million transfers | 7.6 GB | 36.7 GB |

Memory is the server's peak resident memory. TigerBeetle allocates all of its memory when it starts. tiger-blood's
grows until its cache is full, and it also uses the operating system's file cache, which is not in this number.

## With tags and past balances

The table above is for transfers without `user_data`, between accounts without a history. tiger-blood could do neither
before 2027-01-01, and it does less work when they are not used. TigerBeetle does most of the work either way. So this is
the fairer comparison: one client, 5 million transfers in batches of 8189, with what the left column says. Medians of three
runs on 2027-01-01, and of seven for the first number, on a machine of the same kind.

| Workload | tiger-blood, transfers/s | TigerBeetle, transfers/s | Ratio | Disk, tiger-blood | Disk, TigerBeetle |
|---|---:|---:|---:|---:|---:|
| Neither | **741,000** | 465,000 | 1.6 | 1.0 GB | 5.9 GB |
| All three `user_data` fields in every transfer | **573,000** | 358,000 | 1.6 | 1.4 GB | 7.7 GB |
| Every account keeps its past balances | **582,000** | 446,000 | 1.3 | 2.0 GB | 6.8 GB |
| Both | **377,000** | 359,000 | 1.05 | 2.3 GB | 8.6 GB |

With both, the two are about as fast: three runs of tiger-blood took between 359,000 and 398,000 a second, and three of
TigerBeetle between 332,000 and 364,000.

**What came with them costs next to nothing when it is not used.** The version before and this one took turns, four runs
each. The medians are 765,000 before and 737,000 now with one client, 804,000 and 811,000 with four, and 430,000 and
410,000 in a cluster of three. So it may be up to 5% slower, or not at all: the runs of one version differ by more than
that. Counted in processor instructions, the same work takes 2% more.

## What was equal

- **The machine:** a cloud virtual machine with 4 cores (Xeon, 2.3 GHz), 16 GB of memory and ext4. Only one ledger ran
  at a time, and they took turns at going first. The load generator and the servers shared the cores.
- **The load:** one [program](../bench/load.c) makes the same transfers in the same order for both. It uses
  TigerBeetle's own C client library for TigerBeetle, and tiger-blood's protocol over TCP for tiger-blood.
- **Durability:** both answer once a transfer is synced to disk: TigerBeetle writes with `O_DIRECT` and `O_DSYNC`,
  tiger-blood calls `fsync`. In the cluster, both wait for two of three servers.
- **Memory:** both had a cache of 1 GiB for data. The servers ran under one limit of 4 GiB, or 12 GiB for the cluster,
  that includes the operating system's file cache.
- **Processor features:** tiger-blood was built for `x86-64-v3`, not for this exact processor.
- **Correctness:** every result was checked, and at the end the accounts' totals had to add up to what was sent.

## What is not equal

- **TigerBeetle indexes more.** It keeps indexes over a transfer's accounts, amount, code, ledger and more, and a
  record of each balance change for every account. This can't be turned off. It costs time and explains much of the disk
  use. tiger-blood indexes `user_data` and keeps past balances, but only where they are
  [used](#with-tags-and-past-balances).
- **TigerBeetle is ready for real money.** It has years of testing behind it. tiger-blood is new, and its language is
  pre-alpha.
- **The cluster ran on one machine.** Three servers and the client shared 4 cores and one disk. TigerBeetle uses more
  processor time, so this hurts it more. On three machines with a network between them, the result may differ.
- **This is a small virtual machine,** not the fast local disks and larger memory that TigerBeetle recommends. We have
  not measured on such a machine.
- **Transfers were simple:** accounts chosen evenly, no limits, no holds, and no queries at the same time. tiger-blood
  puts off some work for the newest tags until somebody queries them, and here nobody does.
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

On 2027-01-01, with and without tags and past balances:

```text
blood	1	1 10000 5000000 8189 1 growing plain	730503	6.845	10.378	25.173	36.584	843	5.68	995
blood	1	1 10000 5000000 8189 1 growing plain	754319	6.628	9.798	25.654	44.952	843	5.4	996
blood	1	1 10000 5000000 8189 1 growing plain	905877	5.520	8.192	21.030	33.169	843	4.48	994
blood	1	1 10000 5000000 8189 1 growing plain	601809	8.308	12.138	32.831	57.473	843	6.45	993
blood	1	1 10000 5000000 8189 1 growing plain	731861	6.832	10.023	23.749	34.954	843	5.64	993
blood	1	1 10000 5000000 8189 1 growing plain	766500	6.523	9.486	24.244	33.523	843	5.43	993
blood	1	1 10000 5000000 8189 1 growing plain	741336	6.745	10.068	24.540	38.941	843	5.45	993
tb	1	1 10000 5000000 8189 1 growing plain	495273	10.095	13.424	33.419	45.971	3100	11.79	6019
tb	1	1 10000 5000000 8189 1 growing plain	404353	12.365	17.690	39.224	51.280	3100	13.85	6019
tb	1	1 10000 5000000 8189 1 growing plain	464677	10.760	15.407	32.425	42.213	3100	12.5	6019
blood	1	1 10000 5000000 8189 1 growing tags	572524	8.733	12.032	36.007	53.068	878	7.7	1400
blood	1	1 10000 5000000 8189 1 growing tags	524124	9.540	13.056	41.191	71.330	878	8.33	1401
blood	1	1 10000 5000000 8189 1 growing tags	578914	8.637	12.475	35.127	47.366	878	7.54	1401
tb	1	1 10000 5000000 8189 1 growing tags	393269	12.714	16.247	43.372	47.050	3100	14.53	7912
tb	1	1 10000 5000000 8189 1 growing tags	350544	14.264	18.082	56.020	83.508	3100	15.79	7910
tb	1	1 10000 5000000 8189 1 growing tags	358343	13.953	17.199	50.194	61.299	3100	15.95	7912
blood	1	1 10000 5000000 8189 1 growing history	582483	8.584	12.350	35.794	167.500	1116	7.35	2060
blood	1	1 10000 5000000 8189 1 growing history	555972	8.993	12.329	37.171	170.184	1116	7.5	2046
blood	1	1 10000 5000000 8189 1 growing history	602820	8.294	11.523	33.492	107.968	1116	7.25	2044
tb	1	1 10000 5000000 8189 1 growing history	457772	10.922	14.866	33.919	37.822	3100	12.78	6916
tb	1	1 10000 5000000 8189 1 growing history	387075	12.917	16.372	42.547	51.427	3100	15.01	6916
tb	1	1 10000 5000000 8189 1 growing history	446190	11.206	14.638	36.747	40.279	3100	12.84	6916
blood	1	1 10000 5000000 8189 1 growing both	376950	13.264	17.655	50.236	80.845	1171	12	2399
blood	1	1 10000 5000000 8189 1 growing both	358947	13.930	19.845	53.341	82.996	1171	12.51	2400
blood	1	1 10000 5000000 8189 1 growing both	398137	12.558	16.737	48.740	88.252	1171	11.23	2408
tb	1	1 10000 5000000 8189 1 growing both	359399	13.912	16.560	48.637	54.207	3100	15.74	8811
tb	1	1 10000 5000000 8189 1 growing both	364138	13.731	16.310	49.915	59.719	3100	15.7	8811
tb	1	1 10000 5000000 8189 1 growing both	331885	15.065	17.993	54.233	95.301	3100	16.67	8810
```

## Run it yourself

You need Linux on x86-64, Clang, `libdeflate-dev`, and from TigerBeetle 0.18.2: the program from its
[releases](https://github.com/tigerbeetle/tigerbeetle/releases/tag/0.18.2), `src/clients/c/tb_client.h` from its source,
and `libtb_client.so` from its Python package (`pip download --no-deps tigerbeetle==0.18.2`, then unzip it).

```sh
BLOOD_CPU=x86-64-v3 blood build tiger_blood.main --release -o tiger-blood
clang -O2 -march=native -I DIRECTORY_OF_THE_HEADER bench/load.c -o load \
    DIRECTORY_OF_THE_LIBRARY/libtb_client.so -Wl,-rpath,DIRECTORY_OF_THE_LIBRARY -ldeflate -lpthread

# Repeats, servers, clients, accounts, transfers, batch, requests under way, ids:
BLOOD=./tiger-blood TB=./tigerbeetle LOAD=./load bench/run.sh new-directory 3 1 1 10000 5000000 8189 1 growing
# Add tags, history or both for the second table.
```

The first line of the table takes about a minute and 7 GB of disk, and the last about 15 minutes and 40 GB.

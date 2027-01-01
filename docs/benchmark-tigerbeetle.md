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

The table above is for transfers without `user_data`, between accounts without a history. tiger-blood does less work
when they are not used. TigerBeetle does most of the work either way. So this is the fairer comparison: one client,
5 million transfers in batches of 8189, with what the left column says. "Before" is tiger-blood at `b1ddd06`, before the
work on its indexes became cheaper. The three took turns on 2027-01-01, on a machine of the same kind that was slower
at the time. Medians of five runs for the last row and of three for the others.

| Workload | tiger-blood, transfers/s | Before | TigerBeetle, transfers/s | Ratio to TigerBeetle |
|---|---:|---:|---:|---:|
| Neither | **766,000** | 689,000 | 301,000 | 2.5 |
| All three `user_data` fields in every transfer | **478,000** | 353,000 | 208,000 | 2.3 |
| Every account keeps its past balances | **505,000** | 445,000 | 311,000 | 1.6 |
| Both | **438,000** | 316,000 | 247,000 | 1.8 |

With both, the slowest run of tiger-blood (421,000) was faster than the fastest of TigerBeetle (252,000). Other runs on
the same day, when the machine was faster, had 521,000 against 318,000, or 1.6. **So "about 1.6 to 1.8 times" is the
fair thing to say with everything on.** The runs with tags alone differ a lot from each other, so don't rely on
that ratio.

Both at once, in two harder cases:

| Workload, with both | tiger-blood, transfers/s | Before | TigerBeetle, transfers/s | Ratio to TigerBeetle |
|---|---:|---:|---:|---:|
| 20 million transfers, 1 million accounts (one run) | **217,000** | 196,000 | 97,000 | 2.2 |
| 3 million transfers, a cluster of three servers (three runs) | **250,000** | 200,000 | 178,000 | 1.4 |

**Where the time went.** With both on, 43% of the processor's time was for sorting and merging tags. Now they are divided
by the first bits of their marks and sorted as plain numbers, which leaves nothing to merge at a checkpoint. Their runs
have no Bloom filters any more, because nobody ever asked those. And ids that grow over time are no longer put in a
hash table, unless somebody looks for one. No feature, index or sync was given up for it, and the files have the same
format.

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

On 2027-01-01, with and without tags and past balances, when those were new:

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

With tags and past balances, after the work on the indexes. `before` is tiger-blood at `b1ddd06`:

```text
blood	1	1 10000 5000000 8189 1 growing both	422974	11.821	18.208	42.808	87.667	1149	10.09	2439
tb	1	1 10000 5000000 8189 1 growing both	247416	20.209	25.724	74.665	134.858	3100	21.31	8810
before	1	1 10000 5000000 8189 1 growing both	330971	15.107	20.756	59.629	120.487	1171	13.41	2408
blood	1	1 10000 5000000 8189 1 growing both	485264	10.304	15.428	43.650	85.340	1149	8.93	2345
tb	1	1 10000 5000000 8189 1 growing both	241700	20.687	25.667	80.325	109.148	3100	21.23	8810
before	1	1 10000 5000000 8189 1 growing both	309818	16.139	22.414	60.324	84.122	1171	14.45	2399
blood	1	1 10000 5000000 8189 1 growing both	438404	11.405	17.610	40.691	82.455	1156	10.01	2446
tb	1	1 10000 5000000 8189 1 growing both	252293	19.818	24.450	83.454	136.565	3100	21.27	8811
before	1	1 10000 5000000 8189 1 growing both	315984	15.824	21.753	60.682	101.245	1171	13.98	2400
blood	1	1 10000 5000000 8189 1 growing both	439795	11.369	17.395	48.477	111.463	1155	9.63	2360
tb	1	1 10000 5000000 8189 1 growing both	251044	19.917	24.976	73.293	81.871	3100	21.94	8809
before	1	1 10000 5000000 8189 1 growing both	315426	15.852	22.172	57.535	91.104	1171	14.14	2400
blood	1	1 10000 5000000 8189 1 growing both	420696	11.885	18.444	39.687	78.077	1150	10.32	2439
tb	1	1 10000 5000000 8189 1 growing both	229596	21.777	27.260	94.932	143.086	3100	22.6	8810
before	1	1 10000 5000000 8189 1 growing both	355324	14.072	19.487	50.495	90.791	1171	12.67	2399
blood	1	1 10000 5000000 8189 1 growing tags	606364	8.246	12.448	36.365	57.565	870	6.97	1367
tb	1	1 10000 5000000 8189 1 growing tags	283303	17.649	23.606	66.338	77.221	3100	19.71	7912
before	1	1 10000 5000000 8189 1 growing tags	391294	12.778	18.314	52.757	94.751	877	10.44	1405
blood	1	1 10000 5000000 8189 1 growing tags	478258	10.455	15.409	51.648	74.237	870	8.23	1375
tb	1	1 10000 5000000 8189 1 growing tags	171024	29.236	31.213	181.099	276.593	3100	23.28	7911
before	1	1 10000 5000000 8189 1 growing tags	350835	14.252	20.974	63.392	76.741	879	11.26	1403
blood	1	1 10000 5000000 8189 1 growing tags	403878	12.380	17.510	55.525	80.192	870	8.65	1383
tb	1	1 10000 5000000 8189 1 growing tags	208064	24.031	32.150	108.450	130.782	3100	22.43	7909
before	1	1 10000 5000000 8189 1 growing tags	353456	14.146	20.075	63.716	91.521	878	10.95	1405
blood	1	1 10000 5000000 8189 1 growing history	442860	11.290	16.481	44.922	65.849	1100	9.01	2012
tb	1	1 10000 5000000 8189 1 growing history	268164	18.645	24.216	86.362	105.551	3100	19.13	6916
before	1	1 10000 5000000 8189 1 growing history	456599	10.951	15.693	42.929	143.415	1116	9.32	2047
blood	1	1 10000 5000000 8189 1 growing history	504808	9.905	14.724	43.565	54.741	1100	8.15	2023
tb	1	1 10000 5000000 8189 1 growing history	310672	16.094	22.876	55.679	88.897	3100	18.31	6916
before	1	1 10000 5000000 8189 1 growing history	445404	11.226	15.875	45.502	87.979	1116	9.64	2043
blood	1	1 10000 5000000 8189 1 growing history	511816	9.769	14.630	37.954	59.908	1101	8.06	2023
tb	1	1 10000 5000000 8189 1 growing history	316532	15.796	21.021	54.948	73.467	3100	17.87	6916
before	1	1 10000 5000000 8189 1 growing history	436013	11.468	16.693	45.973	118.817	1116	9.7	2045
blood	1	1 10000 5000000 8189 1 growing plain	793222	6.303	9.264	25.068	54.327	824	5.05	996
tb	1	1 10000 5000000 8189 1 growing plain	314776	15.884	22.367	61.353	75.986	3100	16.85	6019
before	1	1 10000 5000000 8189 1 growing plain	588166	8.501	12.567	35.922	50.911	843	6.63	998
blood	1	1 10000 5000000 8189 1 growing plain	741331	6.745	9.875	24.666	40.219	824	5.3	993
tb	1	1 10000 5000000 8189 1 growing plain	301481	16.585	21.810	79.299	109.099	3100	17.12	6019
before	1	1 10000 5000000 8189 1 growing plain	688681	7.260	10.833	26.310	34.965	843	6.13	993
blood	1	1 10000 5000000 8189 1 growing plain	765858	6.529	9.495	26.689	44.945	824	5.24	1000
tb	1	1 10000 5000000 8189 1 growing plain	293429	17.040	22.415	67.523	88.988	3100	17.63	6019
before	1	1 10000 5000000 8189 1 growing plain	693851	7.206	10.732	25.897	41.605	843	6.07	994
blood	1	1 10000 5000000 8189 1 random plain	457645	10.926	16.747	35.402	46.072	1014	9.49	994
before	1	1 10000 5000000 8189 1 random plain	408425	12.242	18.972	39.769	64.280	1018	10.45	994
blood	1	1 10000 5000000 8189 1 random plain	402647	12.418	18.802	38.445	56.910	1013	10.57	993
before	1	1 10000 5000000 8189 1 random plain	440705	11.345	17.644	34.177	63.894	1018	10.01	996
blood	1	1 10000 5000000 8189 1 random plain	457498	10.929	16.441	36.186	55.904	1014	9.54	993
before	1	1 10000 5000000 8189 1 random plain	436380	11.458	17.323	39.468	73.027	1018	9.9	998
blood	1	4 10000 5000000 8189 1 growing plain	725638	6.890	43.695	80.176	102.776	846	5.94	931
before	1	4 10000 5000000 8189 1 growing plain	673890	7.420	46.944	74.470	106.361	851	6.42	931
blood	1	4 10000 5000000 8189 1 growing plain	747561	6.688	41.590	65.940	73.422	847	5.74	931
before	1	4 10000 5000000 8189 1 growing plain	647527	7.722	48.993	75.691	102.058	851	6.5	930
blood	1	4 10000 5000000 8189 1 growing plain	676316	7.393	45.714	93.587	131.917	844	6.14	932
before	1	4 10000 5000000 8189 1 growing plain	612948	8.157	53.377	80.202	97.607	851	6.96	930
blood	1	1 10000 1000000 1 200 growing plain	195066	5.126	0.798	3.148	20.504	194	3.12	206
before	1	1 10000 1000000 1 200 growing plain	183649	5.445	0.858	3.227	22.315	214	3.48	206
blood	1	1 10000 1000000 1 200 growing plain	229301	4.361	0.692	2.269	22.117	196	2.7	206
before	1	1 10000 1000000 1 200 growing plain	163869	6.102	0.910	4.207	24.881	214	3.33	206
blood	1	1 10000 1000000 1 200 growing plain	204416	4.892	0.720	3.196	20.983	191	2.89	206
before	1	1 10000 1000000 1 200 growing plain	118907	8.410	1.043	8.128	37.941	214	3.8	206
blood	1	1 1000000 20000000 8189 1 growing both	217259	92.056	32.261	143.165	206.812	1210	82.29	10091
before	1	1 1000000 20000000 8189 1 growing both	195686	102.204	31.380	132.468	259.161	1238	93.08	10079
tb	1	1 1000000 20000000 8189 1 growing both	97432	205.272	78.742	161.940	194.704	3100	196.29	31329
blood	3	1 10000 3000000 8189 1 growing both	260318	11.524	29.457	101.594	134.301	3169	17.75	5148
before	3	1 10000 3000000 8189 1 growing both	200350	14.974	35.621	78.355	135.299	3195	24.35	5148
tb	3	1 10000 3000000 8189 1 growing both	185206	16.198	38.099	95.220	100.597	9336	37.82	14392
blood	3	1 10000 3000000 8189 1 growing both	250135	11.994	30.016	112.527	148.546	3167	18.48	5146
before	3	1 10000 3000000 8189 1 growing both	201687	14.875	34.840	92.185	134.791	3200	24.05	5149
tb	3	1 10000 3000000 8189 1 growing both	178003	16.854	39.754	97.963	101.210	9336	39.7	14408
blood	3	1 10000 3000000 8189 1 growing both	231009	12.987	32.145	93.265	170.299	3169	19.48	5152
before	3	1 10000 3000000 8189 1 growing both	196844	15.241	34.258	101.072	168.206	3192	25.42	5148
tb	3	1 10000 3000000 8189 1 growing both	176610	16.987	38.125	98.830	106.803	9336	39.33	14429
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

#!/usr/bin/env bash
# Runs one workload on both ledgers in turn, on this machine, and prints one line per run.
#
#   BLOOD=path/to/tiger-blood TB=path/to/tigerbeetle LOAD=path/to/load \
#       ./run.sh NEW_DIRECTORY REPEATS SERVERS CLIENTS ACCOUNTS TRANSFERS BATCH INFLIGHT growing|random [plain|tags|history|both]
#
# Each run starts from an empty ledger. With MEMORY_CGROUP set to a memory cgroup (v1), the servers run in it, so
# that its limit covers what they allocate and the file cache of the operating system.
set -euo pipefail
work=$1 repeats=$2 servers=$3
shift 3
mkdir "$work" # fails when it exists, so nothing of yours is ever removed below
pids=()
trap '[ ${#pids[@]} = 0 ] || kill "${pids[@]}" 2>/dev/null || true' EXIT

start() { # LOGFILE COMMAND...
    local log=$1
    shift
    (
        [ -z "${MEMORY_CGROUP:-}" ] || echo "$BASHPID" >"$MEMORY_CGROUP/cgroup.procs"
        exec "$@" >>"$log" 2>&1
    ) &
    pids+=($!)
}

for ((r = 1; r <= repeats; r++)); do
    # Take turns at going first.
    if ((r % 2)); then order="blood tb"; else order="tb blood"; fi
    for which in $order; do
        dir=$work/$which-$r
        mkdir "$dir"
        pids=()
        list=""
        [ $which = blood ] && base=7171 || base=3001
        for ((i = 0; i < servers; i++)); do list+=${list:+,}127.0.0.1:$((base + i)); done
        for ((i = 0; i < servers; i++)); do
            if [ $which = tb ]; then
                "$TB" format --cluster=0 --replica=$i --replica-count=$servers "$dir/$i" >>"$dir/log-$i" 2>&1
                start "$dir/log-$i" "$TB" start --addresses=$list --cache-grid=1GiB "$dir/$i"
            elif ((servers == 1)); then
                start "$dir/log-$i" "$BLOOD" serve "$dir/$i" --cache 1024
            else
                "$BLOOD" format "$dir/$i" --replica $i --replicas $servers >>"$dir/log-$i"
                start "$dir/log-$i" "$BLOOD" serve "$dir/$i" --cache 1024 --cluster $list
            fi
        done
        sync
        sleep 3
        result=$("$LOAD" $which $list "$@") || { tail -5 "$dir"/log-*; exit 1; }
        memory=0 cpu=0
        for p in "${pids[@]}"; do
            memory=$((memory + $(awk '/VmHWM/ {print $2}' /proc/$p/status) / 1024))
            cpu=$((cpu + $(awk '{print $14 + $15}' /proc/$p/stat)))
        done
        disk=$(du -sm "$dir" | cut -f1)
        kill "${pids[@]}"
        wait "${pids[@]}" 2>/dev/null || true
        pids=()
        # system, servers, load's arguments, then: transfers/s, seconds, ms median, 99%, slowest, MB memory, CPU s, MB disk
        printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' $which $servers "$*" "$result" $memory "$(awk "BEGIN {print $cpu / 100}")" $disk
        rm -r -- "${dir:?}"
        sync
    done
done
rmdir "$work"

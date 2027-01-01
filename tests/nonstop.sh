#!/bin/sh
# Runs the tests that make up their own cases, with cases that nobody has tried yet, for as long as
# it is told to. GitHub does this around the clock (.github/workflows/nonstop.yml).
#
#   sh tests/nonstop.sh 60              an hour
#   sh tests/nonstop.sh 60 7000000      the same, beginning with case 7000000
#
# What fails is written to nonstop-failures/, one file for each, and the run goes on. Each file ends
# with the command that repeats the failure. The exit status is 1 if there was any.
set -u
minutes=${1:?how many minutes?}
first=${2:-$(($(date +%s) * 100000))}
workers=${WORKERS:-$(nproc 2>/dev/null || sysctl -n hw.ncpu)}
out=nonstop-failures
end=$(($(date +%s) + minutes * 60))

# Each line is a file and how many cases of it take about a minute. The clusters come more often.
suites='net/world_tests.blood 150
net/fleet_tests.blood 150
net/world_tests.blood 150
ledger/power_tests.blood 60
net/world_tests.blood 150
net/fleet_tests.blood 150
ledger/replica_tests.blood 60
net/world_tests.blood 150
net/server_tests.blood 300
ledger/repair_tests.blood 60
net/world_tests.blood 150
net/fleet_tests.blood 150
ledger/random_tests.blood 60'
count=$(echo "$suites" | wc -l)

mkdir -p "$out"
blood check || exit 2

# Worker $1 begins at another place in the list and takes other cases than the rest.
work() {
    turn=$(($1 * count / workers))
    seed=$((first + $1 * 10000000))
    cases=0
    while [ "$(date +%s)" -lt "$end" ]; do
        line=$(echo "$suites" | sed -n "$((turn % count + 1))p")
        file=${line% *}
        many=${line#* }
        log=$(mktemp)
        # None takes even a tenth of this. One that does is stuck.
        timeout 1200 blood test "$file" --seeds "$seed:$many" > "$log" 2>&1
        status=$?
        if [ $status -ne 0 ]; then
            name=$(basename "$file" .blood)-$seed
            {
                [ $status -eq 124 ] && echo "No end after 20 minutes."
                grep -v '^skipped\|^query\|^  pass' "$log" | cut -c1-2000 | head -c 20000
                echo
                echo "Repeat: blood test $file --seeds $seed:$many"
            } > "$out/$name.txt"
            echo "$(date -u +%H:%M:%S) $file FAILS, see $out/$name.txt"
        fi
        rm -f "$log"
        cases=$((cases + many))
        seed=$((seed + many))
        turn=$((turn + 1))
    done
    echo "worker $1: tried each test in turn, $cases seeds from $((first + $1 * 10000000)) on"
}

worker=0
while [ "$worker" -lt "$workers" ]; do
    work "$worker" &
    worker=$((worker + 1))
done
wait
[ -z "$(ls "$out")" ]

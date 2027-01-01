#!/bin/sh
# Runs one case of a test of whole clusters and prints what happened in it: who led, what broke, what
# the servers said.
#
#   sh tests/story.sh net/world_tests.blood 'servers come and go' 40255
set -eu
file=${1:?which file?}
name=${2:?part of the name of which test?}
seed=${3:?which seed?}
copy=$(mktemp -d)
trap 'rm -rf "$copy"' EXIT
tar cf - --exclude=.git --exclude=.blood --exclude=node_modules --exclude=./tiger-blood . | tar xf - -C "$copy"
cd "$copy"
# The one constant that makes the tests talk.
sed 's/^priv const TALK: bool = false/priv const TALK: bool = true/' net/machines_tests.blood > talk && mv talk net/machines_tests.blood
blood test "$file" -k "$name" --seeds "$seed:1" --show-output 2>&1 | sed 's/^net.[a-z_]*.blood:[0-9]*: //'

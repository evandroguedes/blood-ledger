#!/bin/sh
# Opens an issue for each test that failed in tests/nonstop.sh, or adds to the one that is open.
# Needs the `gh` program, GH_TOKEN, and GITHUB_REPOSITORY, GITHUB_SHA and RUN_URL.
set -eu
api="repos/$GITHUB_REPOSITORY/issues"
seen=
# It may be there already.
gh api "repos/$GITHUB_REPOSITORY/labels" -f name=simulator -f color=b60205 > /dev/null 2>&1 || true
for file in nonstop-failures/*.txt; do
    [ -e "$file" ] || exit 0
    # Every failed test prints its own command. Without one, something else went wrong.
    again=$(grep -m 1 '^ *rerun: ' "$file" | sed 's/^ *rerun: //') || true
    test=$(echo "$again" | sed -n "s/^blood test '\([^']*\)'.*/\1/p")
    seed=$(echo "$again" | sed -n 's/.*--seeds \([0-9]*\):.*/\1/p')
    suite=$(tail -n 1 "$file" | sed -n 's/^Repeat: blood test \([^ ]*\) .*/\1/p')
    [ -n "$again" ] || again=$(tail -n 1 "$file" | sed 's/^Repeat: //')
    title="Simulator: ${test:-$suite did not finish}"
    # Once for each test and run is enough.
    case "$seen" in *"|$title|"*) continue ;; esac
    seen="$seen|$title|"
    body=$(mktemp)
    {
        echo "The nonstop tests found a case that fails, at commit $GITHUB_SHA ([run]($RUN_URL))."
        echo
        echo 'To repeat it:'
        echo
        echo '```sh'
        echo "git checkout $GITHUB_SHA"
        echo "$again"
        case "$suite" in
            net/world_tests.blood | net/fleet_tests.blood)
                [ -z "$test" ] || echo "sh tests/story.sh $suite '${test#*.}' $seed    # tells what happened"
                ;;
        esac
        echo '```'
        echo
        echo '<details><summary>What it said</summary>'
        echo
        echo '```'
        head -c 20000 "$file"
        echo '```'
        echo
        echo '</details>'
    } > "$body"
    number=$(gh api "$api?state=open&labels=simulator&per_page=100" | jq -r --arg title "$title" '[.[] | select(.title == $title) | .number][0] // empty')
    if [ -n "$number" ]; then
        gh api "$api/$number/comments" -F "body=@$body" --jq .html_url
    else
        gh api "$api" -f "title=$title" -F "body=@$body" -f 'labels[]=simulator' --jq .html_url
    fi
    rm -f "$body"
done

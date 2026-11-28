#!/usr/bin/env bash
# usage: scripts/eval-watchdog.sh <silent-seconds> <command> [args...]
# runs the command in its own process group and streams its output. after <silent-seconds> with no new output it dumps
# the state of every bun in that group (threads, wait channels, fds) and the process table, kills the group, and exits
# 124. it runs outside bun, so it still fires when bun's event loop stops delivering events (an eval once hung silent
# until a 10 minute step timeout, then left an orphan bun).
set -u
silent=$1; shift
log=$(mktemp); chunk=$(mktemp)
trap 'rm -f "$log" "$chunk"' EXIT
set -m; "$@" >"$log" 2>&1 & pid=$!; set +m
offset=0; idle=0
flush() { tail -c +$((offset + 1)) "$log" >"$chunk"; n=$(wc -c <"$chunk"); cat "$chunk"; offset=$((offset + n)); }
while kill -0 "$pid" 2>/dev/null; do
  sleep 1; flush
  if [ "$n" -gt 0 ]; then idle=0; else idle=$((idle + 1)); fi
  if [ "$idle" -ge "$silent" ]; then
    echo "eval watchdog: no output for ${silent}s from: $*"
    for bun in $(ps -eo pid=,pgid=,comm= | awk -v group="$pid" '$2 == group && $3 ~ /(^|\/)bun$/ { print $1 }'); do
      echo "eval watchdog: bun $bun threads (comm, wchan, stat)"
      for task in /proc/"$bun"/task/*; do [ -d "$task" ] && echo "$task $(cat "$task/comm") $(cat "$task/wchan" 2>/dev/null) $(cat "$task/stat")"; done
      echo "eval watchdog: bun $bun fds"; ls -l /proc/"$bun"/fd 2>&1
    done
    echo "eval watchdog: process table"
    ps -eo pid,ppid,pgid,sid,etimes,args 2>/dev/null || ps -axo pid,ppid,pgid,sess,etime,args
    kill -KILL -- -"$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
    flush
    echo "eval watchdog: killed process group $pid"
    exit 124
  fi
done
wait "$pid"; status=$?
flush
exit "$status"

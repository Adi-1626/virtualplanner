#!/bin/bash
# killport.sh PORT : kill processes whose cmdline names this port (uvicorn --port P / http.server P)
P=$1
for d in /proc/[0-9]*; do
  c=$(tr '\0' ' ' < $d/cmdline 2>/dev/null)
  case "$c" in
    *"uvicorn main:app"*"--port $P"*|*"http.server $P "*) kill ${d#/proc/} && echo "killed ${d#/proc/}: $c";;
  esac
done

# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright 2026 Bogdan Shapovalov and the Fury authors
#
# Runs ON the Windows build box (Git Bash), started through WMI by run.sh.
# usage: box-launch.sh <name> <xiumbrowser|chrome|bare>[-headless] <seed> <timezone> <persona> <exit ip> [agent dir]
# Real Google Chrome gets a throwaway profile and no flags beyond the proxy and
# the debug port; XiumBrowser is the packaged core in C:\xiumbrowser\dist-core (never
# core\src\out: the unpackaged build scored differently, see what-checkers-catch)
# with the agent from <agent dir>\target\release (C:\xiumbrowser, winrel.sh's tree,
# unless a test build is named). --exit-ip gives WebRTC the exit the app's
# launch would (patch 0071); without it the page gathers nothing.
name=$1; kind=$2; seed=$3; tz=$4; persona=$5; exit_ip=$6; agent=${7:-/c/xiumbrowser}
exec >/c/xiumbrowser/logs/ck-$name.log 2>&1
taskkill //F //IM chrome.exe >/dev/null 2>&1; taskkill //F //IM xiumbrowser-agent.exe >/dev/null 2>&1; sleep 2
H=/c/xiumbrowser/ck-$name; rm -rf $H; mkdir -p $H
# chrome-headless and xiumbrowser-headless: the same with --headless=new, to tell what
# any headless Chrome shows from what only a headless XiumBrowser does.
hl=""; case $kind in *-headless) hl=--headless=new; kind=${kind%-headless} ;; esac
if [ "$kind" = chrome ]; then
  exec "/c/Program Files/Google/Chrome/Application/chrome.exe" --user-data-dir="C:\\xiumbrowser\\ck-$name\\profile" \
    --remote-debugging-port=9444 --proxy-server=socks5://127.0.0.1:1080 --no-first-run --no-default-browser-check $hl about:blank
fi
# The XiumBrowser core with no config and no agent, launched like Chrome above: what
# the engine does by itself, apart from the persona.
if [ "$kind" = bare ]; then
  exec "/c/xiumbrowser/dist-core/XiumBrowser/chrome.exe" --user-data-dir="C:\\xiumbrowser\\ck-$name\\profile" \
    --remote-debugging-port=9444 --proxy-server=socks5://127.0.0.1:1080 --no-first-run --no-default-browser-check about:blank
fi
# XIUMBROWSER_CK_CORE (run.sh's XIUMBROWSER_BOX_CORE): a core under test instead of the
# packaged one, e.g. a freshly unpacked build before it is released.
core=${XIUMBROWSER_CK_CORE:-C:\\xiumbrowser\\dist-core\\XiumBrowser\\chrome.exe}
export XIUMBROWSER_HOME="C:\\xiumbrowser\\ck-$name"
# A persona file in the tree, or a catalogue id the agent resolves itself.
p="C:\\xiumbrowser\\shared\\personas\\$persona.json"; [ -f "/c/xiumbrowser/shared/personas/$persona.json" ] || p=$persona
# A bisect: ck-patch.json beside this script is merged over the config
# (xiumbrowser-agent's XIUMBROWSER_TMP_CONFIG_PATCH); run.sh removes it, exp runs write it.
[ -f /c/xiumbrowser/ck-patch.json ] && export XIUMBROWSER_TMP_CONFIG_PATCH="$(cat /c/xiumbrowser/ck-patch.json)"
exec "$agent/target/release/xiumbrowser-agent.exe" launch "$p" \
  --proxy socks5://127.0.0.1:1080 --debug-port 9444 --seed "$seed" --timezone "$tz" \
  --core "$core" --profile-dir "C:\\xiumbrowser\\ck-$name\\profile" --url about:blank --exit-ip "$exit_ip" \
  ${hl:+--headless}

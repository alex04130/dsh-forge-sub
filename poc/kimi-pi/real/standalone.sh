#!/bin/sh
# standalone.sh：kd-reuse-standalone（第 12 步）的跑法。不起 DSH。把本模块的 HEAD 用 git archive 解到副本（<副本>/module），本目录复制到
# <副本>/real，在 bwrap 里跑 standalone.mjs 的几段与探针那一份 gen-standalone.mjs（--unshare-net：只有回环；主人的 ~/.dsh 盖成空 tmpfs）。
# 两种 ALS 实现各跑一遍（Node 缺省的 AsyncContextFrame 与 --no-async-context-frame）。DSH 安装里的两个包按安装路径 import（DSH_NM）。
#   sh standalone.sh <副本目录> [mem 每段请求数，缺省 3000]
# 结果写到 <副本目录>/out/。
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel)
COPY=$1
N=${2:-3000}
case "$COPY" in "$HOME/.dsh"/*) echo "副本不能在 ~/.dsh 下：$COPY" >&2; exit 2 ;; esac
DSH_BIN=$(command -v dsh)
DSH_ROOT=$(node -e "const fs=require('fs'),p=require('path');let d=p.dirname(fs.realpathSync(process.argv[1]));for(;;){try{if(JSON.parse(fs.readFileSync(p.join(d,'package.json'),'utf8')).name==='@deepseek-ai/dsh'){console.log(d);break}}catch{}const u=p.dirname(d);if(u===d){process.exit(3)}d=u}" "$DSH_BIN")
export DSH_NM="$DSH_ROOT/node_modules"
rm -rf "$COPY"
mkdir -p "$COPY/module" "$COPY/real" "$COPY/out"
git -C "$REPO" archive HEAD | tar -x -C "$COPY/module"
git -C "$REPO" rev-parse HEAD > "$COPY/module.commit"
cp -r "$HERE"/. "$COPY/real"/
rm -rf "$COPY/real/evidence"
cp "$HERE/../dsh-reuse/gen-standalone.mjs" "$COPY/real/gen-standalone.mjs"
SB="bwrap --dev-bind / / --unshare-net --unshare-pid --die-with-parent --proc /proc --tmpfs $HOME/.dsh --chdir $COPY/real"
cd "$COPY/real"
run() { name=$1; shift; echo "== $name"; $SB env DSH_NM="$DSH_NM" REAL_MEM_N="$N" REAL_MEM_MODE="${MODE:-pool}" node "$@" > "../out/$name.txt" 2>&1 || echo "exit $?" >> "../out/$name.txt"; tail -3 "../out/$name.txt"; }
run cold-acf                                         standalone.mjs cold ../out/cold-acf.json
run cold-asynchooks          --no-async-context-frame standalone.mjs cold ../out/cold-asynchooks.json
run stale-acf                --expose-gc               standalone.mjs stale ../out/stale-acf.json
run stale-asynchooks         --expose-gc --no-async-context-frame standalone.mjs stale ../out/stale-asynchooks.json
run pump-acf                                         standalone.mjs pump ../out/pump-acf.json
run pump-asynchooks          --no-async-context-frame standalone.mjs pump ../out/pump-asynchooks.json
MODE=pool        run mem-pool-acf        --expose-gc standalone.mjs mem ../out/mem-pool-acf.json
MODE=per-request run mem-per-request-acf --expose-gc standalone.mjs mem ../out/mem-per-request-acf.json
MODE=pool        run mem-pool-asynchooks --expose-gc --no-async-context-frame standalone.mjs mem ../out/mem-pool-asynchooks.json
run gen-acf                                          gen-standalone.mjs ../out/r-generators-standalone-acf.json
run gen-asynchooks           --no-async-context-frame gen-standalone.mjs ../out/r-generators-standalone-asynchooks.json

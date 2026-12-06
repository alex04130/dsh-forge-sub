#!/bin/sh
# run-real.sh：第 12 步的跑法。把本模块的 HEAD 用 git archive 解到 ~/.dsh 以外的副本（<副本>/module），本目录复制到 <副本>/real，
# 再用 seams 的 runner 跑一个实验（seams 沙箱把 ~/.dsh 盖住了，DSH 只看得见副本）。
#   sh run-real.sh <副本目录> <实验文件名> [--port 3230] [--timeout 秒]
# 副本目录已存在时整个换掉。端口只用 3230–3249；3231（假上游）与 3232（第二个 DSH）在沙箱里另有用处，不能给 --port。
# 环境：SEAMS_RUN（seams 的 run.mjs，缺省 $HOME/.dsh/forge/seams/run.mjs）；SEAMS_SCRATCH_ROOT（运行目录的根，缺省 <副本目录>/../seams）。
# 不跑 npm install：本模块要的两个包是可选的 peer，由 DSH 的 peer 拦截交给 DSH 安装里那一份。
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel)
COPY=$1; shift
EXP=$1; shift
case "$COPY" in "$HOME/.dsh"/*) echo "副本不能在 ~/.dsh 下（seams 沙箱看不见）：$COPY" >&2; exit 2 ;; esac
rm -rf "$COPY"
mkdir -p "$COPY/module" "$COPY/real"
git -C "$REPO" archive HEAD | tar -x -C "$COPY/module"
git -C "$REPO" rev-parse HEAD > "$COPY/module.commit"
cp -r "$HERE"/. "$COPY/real"/
rm -rf "$COPY/real/evidence"
: "${SEAMS_RUN:=$HOME/.dsh/forge/seams/run.mjs}"
: "${SEAMS_SCRATCH_ROOT:=$(dirname "$COPY")/seams}"
mkdir -p "$SEAMS_SCRATCH_ROOT"
export SEAMS_SCRATCH_ROOT
node "$SEAMS_RUN" "$COPY/real/$EXP" "$@"

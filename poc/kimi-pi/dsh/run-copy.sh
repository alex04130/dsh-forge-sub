#!/bin/sh
# run-copy.sh：把本目录复制到 ~/.dsh 以外（seams 沙箱把 ~/.dsh 盖住了，DSH 看不见这里），再用 seams 的 runner 跑一个实验。
#   sh run-copy.sh <副本目录> <实验文件名> [--port 3230] [--timeout 秒]
# 副本目录已存在时整个换掉。端口只用 3230–3239；3231（假上游）与 3232（第二个 DSH）在沙箱里另有用处，不能给 --port。
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
COPY=$1; shift
EXP=$1; shift
rm -rf "$COPY"
mkdir -p "$COPY"
cp -r "$HERE"/. "$COPY"/
rm -rf "$COPY/evidence"
node /home/alex/.dsh/forge/seams/run.mjs "$COPY/$EXP" "$@"

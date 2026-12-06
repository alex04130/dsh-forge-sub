#!/bin/sh
# run-break.sh：把 dsh-reuse 整个复制到 ~/.dsh 以外（seams 沙箱把 ~/.dsh 盖住了），再用 seams 的 runner 跑 break/ 下的一个实验。
#   sh break/run-break.sh <副本目录> <实验文件名> [--port 3245] [--timeout 秒]
# 本核查只用 3245–3249：DSH 用 --port 给的（3245、3247、3248），假上游在沙箱自己的网络命名空间里用 3246。
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
COPY=$1; shift
EXP=$1; shift
rm -rf "$COPY"
mkdir -p "$COPY"
cp -r "$HERE"/. "$COPY"/
rm -rf "$COPY/evidence" "$COPY/break/evidence"
node /home/alex/.dsh/forge/seams/run.mjs "$COPY/break/$EXP" "$@"

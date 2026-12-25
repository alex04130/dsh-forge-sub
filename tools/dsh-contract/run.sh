#!/bin/sh
# Kimi 与 OpenCode 内层的契约（与 Grok 输出上限一条）对着指定的几份真 DSH 安装跑，以及重录 Kimi 的夹具。
#
# 用法：sh tools/dsh-contract/run.sh <安装前缀>…                       （npm run test:dsh -- <安装前缀>…）
#       sh tools/dsh-contract/run.sh --record <安装前缀> [--out <目录>]
#   安装前缀是装着 lib/node_modules/@deepseek-ai/dsh 的那个目录（npm 的全局前缀）。用哪几份只从参数来：不找 PATH，没有缺省。
#
# 都经 tools/sandbox-test/run.sh 在断网沙箱里跑（运行目录照它的 SUB_SANDBOX_SCRATCH），安装只读地挂进去。每份安装另起一个 node 进程，跑
# 38 条：载入 1、契约 21（tests/contracts/kimi-inner.contract.js，照这一对版本的夹具）、OpenCode 15（opencode.mjs）、Grok 输出上限 1。
# 退出码：0 package.json 的 forgeKimiTested 每一对都跑了、全过；1 有失败（同时有没跑的也是 1）；4 没有失败，但表里有的一对没给安装；
#   3 命令成功但有假厂商命令被调过（沙箱脚本的）；64 用法不对。
#
# --record：以第一套夹具的 upstream、probeVerdict 为输入，录这份安装的内层交来什么，写出 dsh-failures.json 与 dsh-models.json。
#   不给 --out 写进 tests/fixtures/kimi/<DSH 的 pi 包版本>_<pi-ai 版本>/（已有就覆盖，由 git diff 看变了什么）；给了只写那个目录（没有就建）。
#   版本不在表里也能录。录好看过差别，再加进 forgeKimiTested 与 tests/fixtures/kimi/sets.mjs。
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
usage() {
  echo "用法：sh tools/dsh-contract/run.sh <安装前缀>…" >&2
  echo "      sh tools/dsh-contract/run.sh --record <安装前缀> [--out <目录>]" >&2
  exit 64
}
mode=check; out=
case "${1:-}" in
  --record)
    mode=record
    [ $# -eq 2 ] || { [ $# -eq 4 ] && [ "$3" = --out ] && [ -n "$4" ]; } || usage
    [ $# -eq 2 ] || out=$4
    set -- "$2"
    ;;
esac
[ $# -gt 0 ] || usage
NL='
'
list=
for prefix in "$@"; do
  case "$prefix" in ''|-*|*"$NL"*) usage ;; esac
  list=$list${list:+$NL}$prefix
done
if [ -n "$out" ]; then
  mkdir -p -- "$out"
  SUB_SANDBOX_OUT=$(CDPATH= cd -- "$out" && pwd)
  export SUB_SANDBOX_OUT
else
  unset SUB_SANDBOX_OUT
fi
SUB_SANDBOX_DSH=$list
export SUB_SANDBOX_DSH
exec sh "$HERE/../sandbox-test/run.sh" node tools/dsh-contract/run.mjs "$mode" "$@"

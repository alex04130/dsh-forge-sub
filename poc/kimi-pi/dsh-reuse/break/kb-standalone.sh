#!/bin/sh
# kb-standalone.sh：独立核查里不经 DSH 的几段。把 dsh-reuse 复制到副本目录，软链 DSH 安装里的两个包，在 bwrap 里跑
# （--unshare-net：只有回环；主人的 ~/.dsh 盖成空 tmpfs）。假上游用 127.0.0.1:3247（沙箱自己的网络命名空间）。
#   sh break/kb-standalone.sh <副本目录>
# 结果写到 <副本目录>/out/。
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
COPY=$1
I=/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules
rm -rf "$COPY"
mkdir -p "$COPY/node_modules/@deepseek-ai" "$COPY/node_modules/@earendil-works" "$COPY/out"
cp -r "$HERE"/. "$COPY"/
rm -rf "$COPY/evidence" "$COPY/break/evidence"
ln -s "$I/@deepseek-ai/dsh-llm-pi-ai" "$COPY/node_modules/@deepseek-ai/dsh-llm-pi-ai"
ln -s "$I/@earendil-works/pi-ai" "$COPY/node_modules/@earendil-works/pi-ai"
SB="bwrap --dev-bind / / --unshare-net --unshare-pid --die-with-parent --proc /proc --tmpfs /home/alex/.dsh --chdir $COPY"
cd "$COPY"
run() { name=$1; shift; echo "== $name"; $SB node "$@" > "out/$name.txt" 2>&1 || echo "exit $?" >> "out/$name.txt"; cat "out/$name.txt"; }
run cold-variant-acf          break/kb-standalone.mjs cold variant out/cold-variant-acf.json
run cold-variant-asynchooks   --no-async-context-frame break/kb-standalone.mjs cold variant out/cold-variant-asynchooks.json
run stale-variant-acf         --expose-gc break/kb-standalone.mjs stale variant out/stale-variant-acf.json
run stale-variant-asynchooks  --expose-gc --no-async-context-frame break/kb-standalone.mjs stale variant out/stale-variant-asynchooks.json
run stale-hardened-acf        --expose-gc break/kb-standalone.mjs stale hardened out/stale-hardened-acf.json
run pump-variant              break/kb-standalone.mjs pump variant out/pump-variant.json
run pump-hardened             break/kb-standalone.mjs pump hardened out/pump-hardened.json
run suite-hardened-acf        break/kb-standalone.mjs suite hardened out/suite-hardened-acf.json
run suite-hardened-asynchooks --no-async-context-frame break/kb-standalone.mjs suite hardened out/suite-hardened-asynchooks.json

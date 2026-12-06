#!/bin/sh
# mem-run.sh：r-memory 与 r-generators 的独立部分（不经 DSH）。把本目录复制到副本目录，软链 DSH 安装里的两个包，
# 在 bwrap 里跑（--unshare-net：只有回环；主人的 ~/.dsh 盖成空 tmpfs）。
#   sh mem-run.sh <副本目录> [每段请求数，缺省 3000]
# 结果写到 <副本目录>/out/。
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
COPY=$1
N=${2:-3000}
I=/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules
rm -rf "$COPY"
mkdir -p "$COPY/node_modules/@deepseek-ai" "$COPY/node_modules/@earendil-works" "$COPY/out"
cp -r "$HERE"/. "$COPY"/
rm -rf "$COPY/evidence"
ln -s "$I/@deepseek-ai/dsh-llm-pi-ai" "$COPY/node_modules/@deepseek-ai/dsh-llm-pi-ai"
ln -s "$I/@earendil-works/pi-ai" "$COPY/node_modules/@earendil-works/pi-ai"
SB="bwrap --dev-bind / / --unshare-net --unshare-pid --die-with-parent --proc /proc --tmpfs /home/alex/.dsh --chdir $COPY"
cd "$COPY"
$SB node gen-standalone.mjs out/r-generators-standalone-acf.json > out/gen-acf.txt
$SB node --no-async-context-frame gen-standalone.mjs out/r-generators-standalone-asynchooks.json > out/gen-asynchooks.txt
mkdir -p out/snap-pool out/snap-pool-ah
KR_MEM_N=$N KR_MEM_SNAPSHOT_DIR=$COPY/out/snap-pool $SB node --expose-gc mem.mjs pool out/r-memory-pool.json "$COPY/home-pool" | tee out/mem-pool.txt
KR_MEM_N=$N $SB node --expose-gc mem.mjs per-request out/r-memory-per-request.json "$COPY/home-per-request" | tee out/mem-per-request.txt
KR_MEM_N=$N KR_MEM_SNAPSHOT_DIR=$COPY/out/snap-pool-ah $SB node --expose-gc --no-async-context-frame mem.mjs pool out/r-memory-pool-asynchooks.json "$COPY/home-pool-ah" | tee out/mem-pool-asynchooks.txt
# 谁拉住了还活着的上下文（每个量点各找一两个样本的引用链）
node --max-old-space-size=8192 retainers.mjs --from-result out/r-memory-pool.json out/snap-pool out/r-memory-retainers-pool.json | tee out/retainers-pool.txt
node --max-old-space-size=8192 retainers.mjs --from-result out/r-memory-pool-asynchooks.json out/snap-pool-ah out/r-memory-retainers-pool-asynchooks.json | tee out/retainers-pool-asynchooks.txt

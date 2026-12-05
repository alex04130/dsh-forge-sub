#!/bin/sh
# setup-own-copy.sh：给探针插件放「自己的一份」pi 库（代替本模块自己的 npm 依赖）。
# 从 DSH 的安装目录原样复制 @earendil-works/pi-ai 与 Kimi 这条路上它要的三个包（openai、partial-json、@earendil-works/pi-telemetry），
# 放进 probe/node_modules；load-both 的 node_modules 指到同一份（符号链接）。不联网、不改 DSH 的安装。
# 用法：sh setup-own-copy.sh            （在本目录里跑；已存在就先删掉重放）
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
DSH_NM=/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules
OWN="$HERE/probe/node_modules"
rm -rf "$OWN"
mkdir -p "$OWN/@earendil-works"
cp -a "$DSH_NM/@earendil-works/pi-ai" "$OWN/@earendil-works/pi-ai"
cp -a "$DSH_NM/@earendil-works/pi-telemetry" "$OWN/@earendil-works/pi-telemetry"
cp -a "$DSH_NM/openai" "$OWN/openai"
cp -a "$DSH_NM/partial-json" "$OWN/partial-json"
# load-both：既声明 peer、又有自己的一份（指到 probe 的那份），看哪个赢。
rm -rf "$HERE/load-both/node_modules"
ln -s ../probe/node_modules "$HERE/load-both/node_modules"
# 与 DSH 那份逐字节比一次，证明是同一份代码。
diff -rq "$DSH_NM/@earendil-works/pi-ai" "$OWN/@earendil-works/pi-ai" && echo "pi-ai: 与 DSH 安装里的一份逐字节相同"
node -e "for (const p of ['@earendil-works/pi-ai','openai','partial-json','@earendil-works/pi-telemetry']) { const m = JSON.parse(require('fs').readFileSync('$OWN/' + p + '/package.json','utf8')); console.log(p, m.version, m.license) }"

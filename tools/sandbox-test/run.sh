#!/bin/sh
# 在断网沙箱里跑本模块的测试：假 HOME、会记账的假厂商命令、记下每一次起子进程与连网。
#
# 用法：sh tools/sandbox-test/run.sh [命令…]      不给命令就是 npm test（等同 npm run test:sandbox）
#
# 为什么：插件盘点各家官方 runtime 时会在本机找 agy、~/.claude，找到就用本机的登录起它们。
# 在装了这些 CLI 并登录过的机器上直接跑 npm test，写错的测试会用到真实的登录；在这里跑，它只碰得到假的。
# 沙箱里只有 /usr、/etc、/proc、/dev 与本仓库；真实用户目录一样也不挂进来；没有网络。
#
# 运行目录：环境变量 SUB_SANDBOX_SCRATCH（缺省 ${TMPDIR:-/tmp}/forge-sub-sandbox）下按进程号建；
# 跑完留下 log/（trap.log 假厂商命令被调的记录、spawn.log 起过的子进程、net.log 每一次域名解析与连接，含回环），其余删掉。
# 可选（tools/dsh-contract/run.sh 用，两个都不设时什么也不多挂）：
#   SUB_SANDBOX_DSH  几份 DSH 安装的前缀，一行一个，依次只读挂到 /dsh/1、/dsh/2…（不存在的不挂，由沙箱里的命令报）
#   SUB_SANDBOX_OUT  宿主机上已有的一个目录，可写地挂到 /out（沙箱里别的可写目录除了仓库，跑完就删）
# 退出码：命令自己的退出码；命令成功但有假厂商命令被调过时是 3。
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO=$(CDPATH= cd -- "$HERE/../.." && pwd)
ROOT=${SUB_SANDBOX_SCRATCH:-${TMPDIR:-/tmp}/forge-sub-sandbox}
RUN=$ROOT/run-$$
H=$RUN/home; T=$RUN/tmp; G=$RUN/log; TR=$RUN/traps
mkdir -p "$H/.claude" "$H/.gemini/antigravity-cli" "$H/.codex" "$H/.local/bin" "$T" "$G" "$TR"
for d in .claude .gemini/antigravity-cli .codex; do echo dummy > "$H/$d/dummy"; done
for n in agy claude codex gemini kimi grok; do
  printf '#!/bin/sh\necho "%s $*" >> /glog/trap.log\nexit 7\n' "$n" > "$TR/$n"
  chmod +x "$TR/$n"; cp "$TR/$n" "$H/.local/bin/$n"
done
: > "$G/trap.log"; : > "$G/spawn.log"; : > "$G/net.log"
[ $# -gt 0 ] || set -- npm test
# 多挂的几样写在命令前面（bwrap 的选项在前、命令在后）
if [ -n "${SUB_SANDBOX_DSH:-}" ]; then
  n=0
  while IFS= read -r prefix; do
    n=$((n + 1))
    set -- --ro-bind-try "$prefix" "/dsh/$n" "$@"
  done <<EOF_DSH
$SUB_SANDBOX_DSH
EOF_DSH
fi
[ -z "${SUB_SANDBOX_OUT:-}" ] || set -- --bind "$SUB_SANDBOX_OUT" /out "$@"
code=0
bwrap --unshare-net --die-with-parent \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/sbin /sbin \
  --ro-bind /etc /etc --proc /proc --dev /dev --tmpfs /tmp \
  --bind "$REPO" /work --bind "$H" /sandhome --bind "$T" /stmp --bind "$G" /glog --ro-bind "$HERE" /tools --ro-bind "$TR" /traps \
  --chdir /work --setenv HOME /sandhome --setenv TMPDIR /stmp --setenv PATH /traps:/usr/local/bin:/usr/bin:/bin \
  --setenv GUARD_LOG /glog/spawn.log --setenv NODE_OPTIONS "--import=/tools/guard.mjs --import=/tools/net.mjs" \
  --setenv NO_UPDATE_NOTIFIER 1 --setenv npm_config_update_notifier false \
  "$@" || code=$?
rm -rf "$H" "$T" "$TR"
traps=$(wc -l < "$G/trap.log")
# 回环以外的目标（沙箱里没有网，连不出去；列出来是为了看见谁在试）
outside=$(grep -o '"v":"[^"]*"' "$G/net.log" | sed 's/^"v":"//; s/"$//' | grep -vE '^(pipe:|localhost(:|$)|127\.|::1|\[::1\]|0\.0\.0\.0|::(:|$))' | sort -u | tr '\n' ' ' || true)
echo "sandbox-test: 退出码 $code；假厂商命令被调 $traps 次；起子进程 $(wc -l < "$G/spawn.log") 次；回环以外的连网目标：${outside:-无}；记录在 $G"
if [ "$traps" -ne 0 ]; then
  echo "sandbox-test: 有代码起了厂商命令（见 $G/trap.log）：在真机器上它用到的会是真实的登录" >&2
  [ "$code" -ne 0 ] || code=3
fi
exit "$code"

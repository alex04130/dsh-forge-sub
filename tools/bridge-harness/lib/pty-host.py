#!/usr/bin/env python3
# C2（claude-bridge 方案第 10 节「补」）：在一个伪终端上起 DSH，摆成主人在终端里的样子——终端 → 交互 shell → 前台作业 DSH。
# 只用标准库；由 lib/inside.mjs 的 startTtyChild 在台子的沙箱里起（python3 -I），不连网，不读任何凭据。
#
# 两层：
#   终端这一层（本进程）：开伪终端、攥着主端，把 DSH 写到终端上的输出写进日志；从标准输入一行收一条命令：
#     intr            往主端写一个 ^C：行规程把 SIGINT 发给终端的前台进程组（不是只发给一个 pid）
#     intr2 <毫秒>    写一个 ^C，隔这么久再写一个（连按两下）
#     hup             关掉主端（关终端窗口）：内核挂断从端，给会话首进程（shell 这一层）发 SIGHUP
#     kill            SIGKILL DSH 的进程组与 shell 这一层（台子收尾用）
#     标准输入到头（起它的那个进程没了）照 kill 做。
#   shell 这一层（子进程）：setsid，把从端设成控制终端；fork 出 DSH，让它自领一个进程组、成为前台进程组（交互 shell 的作业控制），
#     信号处置恢复成缺省后 exec DSH；等它退出，把终端收回给自己，退出状态经一根管道报上来，然后像交互 shell 一样留着，直到终端挂断。
#     收到 SIGHUP（终端挂断）时照 bash 的做法把 SIGHUP 转发给还活着的作业（整个进程组），接着等它退出（为了报出退出状态）。
# 标准输出上一行一个 JSON 事件：started（DSH 的 pid）、ready（DSH 打印了 web 地址；地址本身不出，里面有启动令牌）、
#   sent（发了什么、何时）、hup-forwarded、exit（退出码或信号、何时）、done。时刻都是 Unix 毫秒。
# 有上限：整个生命不超过给的毫秒数，到了就 SIGKILL DSH 的进程组与 shell 这一层。
# C2b：本进程是「子孙收养者」（PR_SET_CHILD_SUBREAPER）：DSH 先死时它的子进程（CLI、看守进程）过继到这里，由这里收尸，
#   每收一个报一条 reaped（pid、退出码或信号、何时）——CLI 是被 SIGKILL 的（看守进程动的手）还是自己退的，只有收尸的人知道。
#   真终端里这些孤儿也是过继给一个收养者（会话管理器或 init），这里只是把收养者放在能报出退出状态的地方。
#
# 用法：python3 -I pty-host.py <日志文件> <最长毫秒> <DSH 可执行文件> [参数…]
import ctypes
import fcntl
import json
import os
import re
import select
import signal
import sys
import termios
import time

ANSI = re.compile(rb'\x1b\[[0-9;?]*[A-Za-z]')
READY = re.compile(rb'dsh web: https?://')
# exec 之前恢复成缺省的信号（python 自己忽略 SIGPIPE、SIGXFSZ；shell 这一层忽略作业控制的几个）
RESET = [signal.SIGINT, signal.SIGQUIT, signal.SIGTSTP, signal.SIGTTIN, signal.SIGTTOU, signal.SIGPIPE, signal.SIGXFSZ,
         signal.SIGHUP, signal.SIGTERM, signal.SIGCHLD]


def now_ms():
    return time.time_ns() // 1_000_000


def put(fd, obj):
    try:
        os.write(fd, (json.dumps(obj) + '\n').encode())
    except OSError:
        pass


def status_of(status):
    if os.WIFEXITED(status):
        return {'code': os.WEXITSTATUS(status), 'signal': None}
    if os.WIFSIGNALED(status):
        return {'code': None, 'signal': signal.Signals(os.WTERMSIG(status)).name}
    return {'code': None, 'signal': None}


PR_SET_CHILD_SUBREAPER = 36


def become_subreaper():
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        return libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0
    except (OSError, AttributeError):
        return False


def reap_orphans(shell):
    # 收过继来的子进程（不碰 shell 这一层：它的退出状态由最后的 waitpid 取）；不等
    me = str(os.getpid())
    try:
        names = os.listdir('/proc')
    except OSError:
        return
    for name in names:
        if not name.isdigit() or int(name) == shell:
            continue
        try:
            with open('/proc/' + name + '/stat', 'rb') as f:
                text = f.read()
            fields = text[text.rindex(b')') + 2:].split(b' ')
            if fields[1].decode() != me:
                continue
            got, status = os.waitpid(int(name), os.WNOHANG)
        except (OSError, ValueError, IndexError):
            continue
        if got != 0:
            put(1, {'ev': 'reaped', 'pid': got, **status_of(status), 'at': now_ms()})


def shell_layer(slave, argv, report, max_ms):
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    for fd in (0, 1, 2):
        os.dup2(slave, fd)
    if slave > 2:
        os.close(slave)
    for s in (signal.SIGTTOU, signal.SIGTTIN, signal.SIGTSTP, signal.SIGINT, signal.SIGQUIT):
        signal.signal(s, signal.SIG_IGN)
    pid = os.fork()
    if pid == 0:
        try:
            os.setpgid(0, 0)
            os.tcsetpgrp(0, os.getpgrp())
            for s in RESET:
                signal.signal(s, signal.SIG_DFL)
            os.execv(argv[0], argv)
        finally:
            os._exit(127)
    try:
        os.setpgid(pid, pid)
    except OSError:
        pass
    try:
        os.tcsetpgrp(0, pid)
    except OSError:
        pass
    put(report, {'ev': 'started', 'pid': pid, 'shell': os.getpid(), 'at': now_ms()})
    alive = [True]
    hung = [False]

    def on_hup(_signum, _frame):
        at = now_ms()
        hung[0] = True
        if alive[0]:
            try:
                os.killpg(pid, signal.SIGHUP)
            except OSError:
                pass
            put(report, {'ev': 'hup-forwarded', 'at': at})
        else:
            os._exit(0)

    signal.signal(signal.SIGHUP, on_hup)
    _, status = os.waitpid(pid, 0)
    alive[0] = False
    put(report, {'ev': 'exit', **status_of(status), 'at': now_ms()})
    if hung[0]:
        os._exit(0)  # 终端已经挂断：bash 转发完 SIGHUP 也就退了
    try:
        os.tcsetpgrp(0, os.getpgrp())
    except OSError:
        pass
    # 像交互 shell 一样留着，直到终端挂断（SIGHUP 时退出）；有上限
    time.sleep(max_ms / 1000)
    os._exit(0)


def main():
    log_path = sys.argv[1]
    max_ms = int(sys.argv[2])
    argv = sys.argv[3:]
    subreaper = become_subreaper()
    master, slave = os.openpty()
    rd, wr = os.pipe()
    shell = os.fork()
    if shell == 0:
        try:
            os.close(master)
            os.close(rd)
            shell_layer(slave, argv, wr, max_ms)
        except BaseException as error:  # noqa: BLE001 — 子进程里什么错都报上去再退
            put(wr, {'ev': 'shell-error', 'error': repr(error)})
        os._exit(1)
    os.close(slave)
    os.close(wr)
    deadline = time.monotonic() + max_ms / 1000
    log = open(log_path, 'ab', buffering=0)
    state = {'master': True, 'reading': True, 'stdin': True, 'ready': False, 'pid': None, 'killed': None}
    tail = b''
    lines = b''
    events = b''

    def kill_all(reason):
        if state['killed'] is not None:
            return
        state['killed'] = reason
        if state['pid'] is not None:
            for fn in (lambda: os.killpg(state['pid'], signal.SIGKILL), lambda: os.kill(state['pid'], signal.SIGKILL)):
                try:
                    fn()
                except OSError:
                    pass
        try:
            os.kill(shell, signal.SIGKILL)
        except OSError:
            pass
        put(1, {'ev': 'killed', 'reason': reason, 'at': now_ms()})

    def close_master():
        if state['master']:
            at = now_ms()
            os.close(master)
            state['master'] = False
            put(1, {'ev': 'sent', 'what': 'hup', 'at': [at]})

    def command(line):
        parts = line.split()
        if not parts:
            return
        if parts[0] == 'intr' and state['master']:
            at = now_ms()
            os.write(master, b'\x03')
            put(1, {'ev': 'sent', 'what': 'intr', 'at': [at]})
        elif parts[0] == 'intr2' and state['master']:
            gap = int(parts[1]) if len(parts) > 1 else 0
            first = now_ms()
            os.write(master, b'\x03')
            time.sleep(gap / 1000)
            second = now_ms()
            os.write(master, b'\x03')
            put(1, {'ev': 'sent', 'what': 'intr2', 'at': [first, second]})
        elif parts[0] == 'hup':
            close_master()
        elif parts[0] == 'kill':
            kill_all('asked')

    while True:
        if time.monotonic() > deadline:
            kill_all('deadline')
        fds = [rd]
        if state['master'] and state['reading']:
            fds.append(master)
        if state['stdin']:
            fds.append(0)
        ready, _, _ = select.select(fds, [], [], 0.25)
        reap_orphans(shell)
        if master in ready and state['master']:
            try:
                data = os.read(master, 65536)
            except OSError:
                data = b''
            if not data:
                state['reading'] = False
            else:
                log.write(data)
                if not state['ready']:
                    tail = (tail + data)[-8192:]
                    if READY.search(ANSI.sub(b'', tail)):
                        state['ready'] = True
                        put(1, {'ev': 'ready', 'at': now_ms()})
        if 0 in ready:
            data = os.read(0, 4096)
            if not data:
                state['stdin'] = False
                kill_all('stdin-closed')
            else:
                lines += data
                while b'\n' in lines:
                    line, lines = lines.split(b'\n', 1)
                    command(line.decode())
        if rd in ready:
            data = os.read(rd, 65536)
            if not data:
                break
            events += data
            while b'\n' in events:
                line, events = events.split(b'\n', 1)
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                if ev.get('ev') == 'started':
                    state['pid'] = ev.get('pid')
                    ev['subreaper'] = subreaper
                put(1, ev)
    _, status = os.waitpid(shell, 0)
    reap_orphans(shell)
    put(1, {'ev': 'done', 'shell': status_of(status), 'killed': state['killed'], 'at': now_ms()})


if __name__ == '__main__':
    main()

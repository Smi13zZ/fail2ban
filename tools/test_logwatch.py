#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""监控文件清单对齐的回归测试（logwatch.reconcile）。

跑法（项目根为工作目录）：

    python tools/test_logwatch.py

为什么要有这一条：fail2ban 只在读到配置的那一刻把 logpath 的通配符展开成具体
文件名，之后不再看目录 —— 日志按天切、或进程重启再切一个的场合，第二天开始
就是「新文件没人读、已删文件还挂在列表里」，而界面上两种状态都长得像正常。
这段对齐逻辑全是「按集合做差再增删」，写错了不会报错，只会静默少监控一个文件。

刻意不用 tempfile.mkdtemp()：Windows 沙箱下新建目录后续写入会 PermissionError，
所以目录固定落在工作区 tmp/_logwatch_test 下，每次开跑先清干净。
"""

import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
BIN = os.path.join(PROJECT, "src", "pkg", "fn-fail2ban", "app", "bin")
WORK = os.path.join(PROJECT, "tmp", "_logwatch_test")

os.environ["TRIM_PKGVAR"] = os.path.join(WORK, "var")
os.environ["TRIM_PKGETC"] = os.path.join(WORK, "etc")
os.environ["TRIM_APPDEST"] = os.path.join(WORK, "target")
os.environ["F2B_SYS_ETC"] = os.path.join(WORK, "system-fail2ban")
os.environ.pop("F2B_MANAGED", None)

if BIN not in sys.path:
    sys.path.insert(0, BIN)

import f2b       # noqa: E402
import logwatch  # noqa: E402

failures = []


def check(condition, label, detail=""):
    if condition:
        print("  PASS  %s" % label)
        return True
    print("  FAIL  %s  <- %s" % (label, detail))
    failures.append(label)
    return False


def reset_workdir():
    if os.path.isdir(WORK):
        shutil.rmtree(WORK, ignore_errors=True)
    for name in ("var", "etc", "target", "system-fail2ban", "logs"):
        os.makedirs(os.path.join(WORK, name), exist_ok=True)
    # reconcile 只处理「配置里真有 logpath」的 Jail：配置为空时它必须什么都不做
    # （那是「没有日志源」，不是「日志源全没了」）。所以这里先给两个 Jail 各写一段。
    write_jail_conf({"fnknock": GLUE_PATH, "sshd": GLUE_PATH})


# 配置里写的 logpath 是通配符，真实值由 resolve 替身给；这里只需要它非空。
GLUE_PATH = "/var/log/glue/*.log"


def write_jail_conf(jails):
    lines = ["[DEFAULT]", "maxretry = 5", ""]
    for name, logpath in sorted(jails.items()):
        lines += ["[%s]" % name, "enabled = true", "logpath = %s" % logpath, ""]
    with open(os.path.join(WORK, "system-fail2ban", "jail.conf"), "w",
              encoding="utf-8") as handle:
        handle.write("\n".join(lines))


class Stub:
    """替身：记录对 f2b 模块的调用，让 reconcile 可以脱开真实 fail2ban 跑。

    add/del 的失败用 ``reject`` 注入 —— 「一个文件加不进去」是真实会发生的
    （文件刚被保留策略删掉），对齐逻辑必须继续处理剩下的，而不是整轮放弃。
    """

    def __init__(self, watched, jails=("fnknock",)):
        self._initial = list(watched)     # 每个 Jail 起点的监控列表
        self.jails = list(jails)
        self.added = []
        self.removed = []
        self.reject = set()               # 这些路径的增删一律失败
        # 每个 Jail 各自一份监控列表：共用一份的话，前一个 Jail 加进来的文件
        # 后一个 Jail 会「本来就有」，多 Jail 的用例就验不出东西。
        self.per_jail = {}

    def watchlist(self, name):
        if name not in self.per_jail:
            self.per_jail[name] = list(self._initial)
        return self.per_jail[name]

    @property
    def watched(self):
        """第一个 Jail 的当前列表（单 Jail 用例的断言就用它）。"""
        return self.watchlist(self.jails[0])

    def install(self):
        self._saved = (f2b.installed, f2b.jail_names, f2b.jail_logpaths,
                       f2b.add_log_path, f2b.del_log_path)
        stub = self

        f2b.installed = lambda: True
        f2b.jail_names = lambda: list(stub.jails)
        f2b.jail_logpaths = lambda name: list(stub.watchlist(name))

        def add(name, path):
            if path in stub.reject:
                return False, "ENOENT"
            bucket = stub.watchlist(name)
            bucket.append(path)
            stub.added.append((name, path))
            return True, ""

        def delete(name, path):
            if path in stub.reject:
                return False, "NOK"
            bucket = stub.watchlist(name)
            if path in bucket:
                bucket.remove(path)
            stub.removed.append((name, path))
            return True, ""

        f2b.add_log_path = add
        f2b.del_log_path = delete

    def restore(self):
        (f2b.installed, f2b.jail_names, f2b.jail_logpaths,
         f2b.add_log_path, f2b.del_log_path) = self._saved


def touch(path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("{}\n")
    return path


def run(stub, desired):
    """跑一次对齐；desired 直接当解析结果，绕开真实路径白名单。"""
    stub.install()
    try:
        return logwatch.reconcile(lambda jail, raw, merged: list(desired))
    finally:
        stub.restore()


# ---------------------------------------------------------------------------
# 用例
# ---------------------------------------------------------------------------

def case_add_new_file():
    """按天切出来的新文件要被加进来。"""
    print("\n[1] 新增文件自动纳入监控")
    reset_workdir()
    base = os.path.join(WORK, "logs")
    old = touch(os.path.join(base, "2026-12-03.log"))
    new = touch(os.path.join(base, "2026-12-04.log"))
    stub = Stub(watched=[old])
    result = run(stub, [old, new])
    check(stub.watched == [old, new], "新文件已纳入监控", stub.watched)
    check([p for _n, p in stub.added] == [new], "只加了差集里那一个", stub.added)
    check(not result["failed"], "没有失败项", result["failed"])


def case_drop_deleted_file():
    """磁盘上已被删掉的文件要从监控列表里摘掉。"""
    print("\n[2] 已删除的文件自动摘除")
    reset_workdir()
    base = os.path.join(WORK, "logs")
    kept = touch(os.path.join(base, "2026-12-04.log"))
    gone = os.path.join(base, "2026-11-01.log")      # 故意不创建
    stub = Stub(watched=[gone, kept])
    result = run(stub, [kept])
    check(stub.watched == [kept], "已删文件已摘除", stub.watched)
    check([p for _n, p in stub.removed] == [gone], "只删了那个不存在的", stub.removed)
    check(not result["failed"], "没有失败项", result["failed"])


def case_keep_unmatched_but_existing():
    """仍然存在、只是不再匹配通配符的文件不能动 —— 那可能是用户手动加的。"""
    print("\n[3] 仍然存在的文件即使不匹配也不删")
    reset_workdir()
    base = os.path.join(WORK, "logs")
    auto = touch(os.path.join(base, "2026-12-04.log"))
    manual = touch(os.path.join(base, "custom.log"))  # 用户手动 addlogpath 的
    stub = Stub(watched=[auto, manual])
    result = run(stub, [auto])
    check(manual in stub.watched, "手动加的文件仍在监控里", stub.watched)
    check(not stub.removed, "没有误删任何存在的文件", stub.removed)
    check(not result["failed"], "没有失败项", result["failed"])


def case_empty_desired_is_noop():
    """一个文件都解析不出来时啥也不做 —— 「不知道期望」不等于「期望为空」。

    这里必须同时放一个「磁盘上已不存在」的文件：那正是删除规则的触发条件。
    只有放进去，才分得清「因为有空集保护而没删」和「因为文件还在而没删」。
    """
    print("\n[4] 期望集合为空时不做任何改动")
    reset_workdir()
    base = os.path.join(WORK, "logs")
    a = touch(os.path.join(base, "a.log"))
    gone = os.path.join(base, "rotated-away.log")     # 故意不创建
    stub = Stub(watched=[a, gone])
    result = run(stub, [])
    check(stub.watched == [a, gone], "现有监控（含已消失的那条）都未被清空",
          stub.watched)
    check(not stub.removed and not stub.added, "没有产生任何增删",
          (stub.added, stub.removed))
    check(not result["failed"], "没有失败项", result["failed"])


def case_unreadable_current_list():
    """读不到当前监控列表时跳过该 Jail，不能当成「当前零个文件」去猜。"""
    print("\n[5] 读不到当前列表时不做猜测")
    reset_workdir()
    base = os.path.join(WORK, "logs")
    gone = os.path.join(base, "rotated-away.log")
    stub = Stub(watched=[gone])
    stub.install()
    saved = f2b.jail_logpaths
    f2b.jail_logpaths = lambda name: None       # 模拟 Jail 没在跑
    try:
        result = logwatch.reconcile(lambda jail, raw, merged: [touch(
            os.path.join(base, "2026-12-04.log"))])
    finally:
        f2b.jail_logpaths = saved
        stub.restore()
    check(not stub.added and not stub.removed, "什么都没动", (stub.added, stub.removed))
    check(len(result["failed"]) == 1, "记了一条失败", result["failed"])


def case_partial_failure_continues():
    """一个文件加不进去时，剩下的还要继续处理。"""
    print("\n[6] 单个失败不影响其余条目")
    reset_workdir()
    base = os.path.join(WORK, "logs")
    good1 = touch(os.path.join(base, "b1.log"))
    good2 = touch(os.path.join(base, "b2.log"))
    bad = touch(os.path.join(base, "b3.log"))
    stub = Stub(watched=[])
    stub.reject = {bad}
    result = run(stub, [good1, bad, good2])
    check(set(stub.watched) == {good1, good2}, "其余两个正常加入", stub.watched)
    check(len(result["failed"]) == 1, "恰好一条失败记录", result["failed"])
    check(result["failed"] and bad in result["failed"][0],
          "失败记录里带上了那个路径", result["failed"])


def case_already_aligned_is_noop():
    """已经完全对齐时不做任何调用 —— 否则每分钟都在无谓地敲 fail2ban。"""
    print("\n[7] 已对齐时零调用")
    reset_workdir()
    base = os.path.join(WORK, "logs")
    a = touch(os.path.join(base, "a.log"))
    b = touch(os.path.join(base, "b.log"))
    stub = Stub(watched=[a, b])
    result = run(stub, [b, a])
    check(not stub.added and not stub.removed, "没有产生任何增删",
          (stub.added, stub.removed))
    check(result["added"] == [] and result["removed"] == [], "结果为空", result)


def case_multiple_jails():
    """多个 Jail 各对齐各的，不会互相串。"""
    print("\n[8] 多 Jail 分别对齐")
    reset_workdir()
    base = os.path.join(WORK, "logs")
    a = touch(os.path.join(base, "a.log"))
    b = touch(os.path.join(base, "b.log"))
    stub = Stub(watched=[a], jails=("fnknock", "sshd"))
    stub.install()
    try:
        calls = []

        def resolve(jail, raw, merged):
            calls.append(jail)
            return [a, b]

        logwatch.reconcile(resolve)
    finally:
        stub.restore()
    check(calls == ["fnknock", "sshd"], "两个 Jail 都解析了一遍", calls)
    # 第一轮把 b 加进来，第二轮就是已对齐；两次判断彼此独立
    check(sorted(p for _n, p in stub.added) == [b, b], "每个 Jail 各加一次", stub.added)


def case_parse_filelist():
    """File list 是空格分隔的，必须按空格切 —— 只按逗号切会整串当一条。"""
    print("\n[9] File list 按空格切分")
    tick = chr(96) + "-"
    output = "\n".join([
        "Status for the jail: fnknock",
        "|- Filter",
        "|  |- Currently failed:\t0",
        "|  |- Total failed:\t0",
        "|  " + tick + " File list:\t/a/1.log /a/2.log /a/3.log",
        tick + " Actions",
        "   |- Currently banned:\t0",
        "   " + tick + " Total banned:\t0",
        "   " + tick + " Banned IP list:\t",
    ])
    data = f2b._parse_status(output)
    check(data.get("fileList") == ["/a/1.log", "/a/2.log", "/a/3.log"],
          "三条路径各自成项", data.get("fileList"))


def case_parse_logpath_output():
    """get <jail> logpath 输出是「一行一个」，要能原样还原成列表。"""
    print("\n[10] logpath 输出解析")
    saved = f2b.client
    tick = chr(96) + "-"
    output = "\n".join([
        "Current monitored log file(s):",
        "|- /var/log/a.log",
        "|- /var/log/with space/b.log",
        tick + " /var/log/c.log",
    ])
    f2b.client = lambda *a, **k: output
    try:
        got = f2b.jail_logpaths("fnknock")
    finally:
        f2b.client = saved
    check(got == ["/var/log/a.log", "/var/log/with space/b.log", "/var/log/c.log"],
          "三行三个路径（含带空格的）", got)

    # 读不到时返回 None，与「零个文件」区分开
    f2b.client = lambda *a, **k: (_ for _ in ()).throw(f2b.Fail2banError("jail 没在跑"))
    try:
        got = f2b.jail_logpaths("fnknock")
    finally:
        f2b.client = saved
    check(got is None, "读不到时返回 None 而不是空列表", got)


def main():
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure:
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except (ValueError, OSError):
                pass
    reset_workdir()
    cases = [case_add_new_file, case_drop_deleted_file, case_keep_unmatched_but_existing,
             case_empty_desired_is_noop, case_unreadable_current_list,
             case_partial_failure_continues,
             case_already_aligned_is_noop, case_multiple_jails,
             case_parse_filelist, case_parse_logpath_output]
    for case in cases:
        case()
    shutil.rmtree(WORK, ignore_errors=True)
    print("")
    if failures:
        print("%d 个用例未通过" % len(failures))
        print("RESULT: FAIL")
        return 1
    print("RESULT: PASS（%d 个用例）" % len(cases))
    return 0


if __name__ == "__main__":
    sys.exit(main())

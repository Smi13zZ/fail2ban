# -*- coding: utf-8 -*-
"""变异测试：把收尾兜底改坏，确认 check_update_mono 会失败。

用 Python 读写（PowerShell 的 Set-Content 会写坏中文），跑完必须还原。
"""
import io
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = os.path.join(ROOT, "src", "pkg", "fn-fail2ban", "app", "web", "app.js")
GATE = os.path.join(ROOT, "tools", "check_update_mono.py")

# (说明, 原文, 替换成)
MUTATIONS = [
    ("探测成功时不再原地收尾（退回「只调 reload」）",
     "      settleInPlace();\n      try { location.reload(); }",
     "      try { location.reload(); }"),
    ("原地收尾不再收起遮罩",
     "    stopUpdatePoll();\n    closeUpOverlay();",
     "    stopUpdatePoll();"),
    ("原地收尾不重新拉数据",
     "    // 拉一遍全局状态，页面上的版本号与各页数据都会换成新进程的\n    refresh(false);",
     "    // 不再拉数据"),
    ("200 但非 JSON 不再当失败",
     "        if (data === null) {",
     "        if (false) {"),
]


def run_gate():
    proc = subprocess.run([sys.executable, GATE], capture_output=True,
                          text=True, encoding="utf-8", errors="replace")
    return proc.returncode, (proc.stdout or "") + (proc.stderr or "")


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except (ValueError, OSError):
                pass

    original = io.open(APP, "r", encoding="utf-8", newline="").read()
    failures = 0
    try:
        for title, old, new in MUTATIONS:
            if original.count(old) != 1:
                print("FAIL  锚点不唯一：%s（%d 次）" % (title, original.count(old)))
                failures += 1
                continue
            io.open(APP, "w", encoding="utf-8", newline="").write(
                original.replace(old, new, 1))
            code, out = run_gate()
            caught = code != 0
            print("%s  %s" % ("ok  " if caught else "FAIL", title))
            if not caught:
                failures += 1
                print("       闸门仍然是绿的 —— 这条约束没被覆盖住")
    finally:
        io.open(APP, "w", encoding="utf-8", newline="").write(original)

    code, out = run_gate()
    if code != 0:
        print("FAIL  还原之后闸门依然失败")
        print(out[-600:])
        failures += 1
    else:
        print("ok    还原后闸门恢复通过")

    print("")
    if failures:
        print("RESULT: FAIL（%d 项）" % failures)
        return 1
    print("RESULT: PASS（%d 个变异全部被捕获）" % len(MUTATIONS))
    return 0


if __name__ == "__main__":
    sys.exit(main())

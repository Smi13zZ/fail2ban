# -*- coding: utf-8 -*-
"""变异测试：把 logwatch 的关键约束改坏，确认 test_logwatch 会失败。

用 Python 读写（PowerShell 的 Set-Content 会把中文写坏），跑完必须还原。
"""
import io
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TARGET = os.path.join(ROOT, "src", "pkg", "fn-fail2ban", "app", "bin", "logwatch.py")
TEST = os.path.join(ROOT, "tools", "test_logwatch.py")

MUTATIONS = [
    ("仍然存在的文件也删（去掉存在性判断）",
     "if item not in wanted and not _exists(item)",
     "if item not in wanted"),
    ("期望为空时照样清空（去掉空集保护）",
     "        if not desired:",
     "        if False:"),
    ("读不到当前列表时当成空列表（去掉 None 判断）",
     "        if current is None:",
     "        if False:"),
]


def main():
    original = io.open(TARGET, "r", encoding="utf-8", newline="").read()
    failures = 0
    try:
        for title, old, new in MUTATIONS:
            if original.count(old) != 1:
                print("FAIL 找不到变异锚点：%s（出现 %d 次）" % (title, original.count(old)))
                failures += 1
                continue
            io.open(TARGET, "w", encoding="utf-8", newline="").write(
                original.replace(old, new, 1))
            proc = subprocess.run([sys.executable, TEST], capture_output=True,
                                  text=True, encoding="utf-8", errors="replace")
            caught = proc.returncode != 0
            print("%s  %s" % ("ok  " if caught else "FAIL", title))
            if not caught:
                failures += 1
                print("       测试仍然是绿的 —— 这条约束没被覆盖住")
    finally:
        io.open(TARGET, "w", encoding="utf-8", newline="").write(original)

    proc = subprocess.run([sys.executable, TEST], capture_output=True,
                          text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        print("FAIL 还原之后测试依然失败")
        print(proc.stdout[-800:])
        failures += 1
    else:
        print("ok   还原后测试恢复通过")

    print("")
    if failures:
        print("RESULT: FAIL（%d 项）" % failures)
        return 1
    print("RESULT: PASS（%d 个变异全部被捕获）" % len(MUTATIONS))
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""校验包内版本号只有 manifest 一个来源。

历史背景：版本号原先在两处手工维护 —— manifest 的 version 与 server.py 的
APP_VERSION 常量。发布时只改前者、忘了后者，CI 闸门会拦下；这类失败已经
发生过两次（v26.11.75 / v26.12.4 首次提交），根因是靠"记得改"来保证一致性。

现在 server.py 的 APP_VERSION 由 _read_manifest_version() 在加载期从 manifest
推导，兜底常量 FALLBACK_VERSION 只用于连 manifest 都读不到的场景。于是本闸门
不再比对两个字面量，而是确认这条推导链完整、且兜底值与 manifest 一致：

  1. server.py 里有 _read_manifest_version()，且 APP_VERSION 由它推导；
  2. 兜底常量 FALLBACK_VERSION 与 manifest 的 version 相同；
  3. 实际执行这段推导，读出来的版本必须等于 manifest 的 version。
"""
import io
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "src" / "pkg" / "fn-fail2ban" / "manifest"
SERVER = ROOT / "src" / "pkg" / "fn-fail2ban" / "app" / "bin" / "server.py"


def manifest_version():
    for line in MANIFEST.read_text(encoding="utf-8").splitlines():
        m = re.match(r"^\s*version\s*=\s*(\S+)", line)
        if m:
            return m.group(1).strip()
    return ""


def main():
    mv = manifest_version()
    src = SERVER.read_text(encoding="utf-8")
    problems = []

    if not mv:
        problems.append("manifest 里找不到 version")

    has_reader = "def _read_manifest_version():" in src
    derived = ("APP_VERSION = _read_manifest_version() or FALLBACK_VERSION" in src)
    if not has_reader:
        problems.append("server.py 缺少 _read_manifest_version()，版本号无法从 manifest 推导")
    if not derived:
        problems.append("server.py 的 APP_VERSION 没有由 _read_manifest_version() 推导")

    m = re.search(r'^FALLBACK_VERSION\s*=\s*"([^"]+)"', src, re.M)
    fallback = m.group(1) if m else ""
    if not fallback:
        problems.append("server.py 里找不到 FALLBACK_VERSION")
    elif mv and fallback != mv:
        problems.append(
            "兜底版本号与 manifest 不一致：manifest=%s / FALLBACK_VERSION=%s" % (mv, fallback))

    # 真正执行推导逻辑，确认读出来就是 manifest 的版本。
    # 用 AST 精确取出该函数源码（正则会被文档字符串里的三引号截断）。
    actual = ""
    if has_reader:
        import ast
        import os
        try:
            tree = ast.parse(src)
            node = next((n for n in tree.body
                         if isinstance(n, ast.FunctionDef)
                         and n.name == "_read_manifest_version"), None)
            if node is None:
                problems.append("AST 里找不到 _read_manifest_version")
            else:
                code = ast.get_source_segment(src, node)
                wrapper = (
                    "import os\n"
                    "def _probe(__file__):\n"
                    + "\n".join("    " + ln for ln in code.splitlines())
                    + "\n    return _read_manifest_version()\n"
                )
                ns = {}
                exec(compile(wrapper, "<probe>", "exec"), ns)
                actual = ns["_probe"](str(SERVER))
        except Exception as exc:  # noqa: BLE001
            problems.append("执行推导函数失败：%r" % (exc,))
    if actual and mv and actual != mv:
        problems.append("推导出的版本 %s 与 manifest 的 %s 不一致" % (actual, mv))

    print("manifest version    : %s" % (mv or "(缺)"))
    print("FALLBACK_VERSION    : %s" % (fallback or "(缺)"))
    print("推导得到的版本      : %s" % (actual or "(未取到)"))
    for p in problems:
        print("FAIL " + p)
    print("RESULT: %s" % ("PASS" if not problems else "FAIL"))
    return 0 if not problems else 1


if __name__ == "__main__":
    sys.exit(main())

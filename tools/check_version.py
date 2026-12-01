#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""适配「版本号只在 manifest 一处」的新结构。

旧检查比对 manifest 与 server.py 里两个手写的版本号。
现在 server.py 的 FALLBACK_VERSION 是打包期注入的占位值 0.0.0+source，
所以检查目标变成：
  1. 源码里的 FALLBACK_VERSION 必须是占位值（不该是具体版本号，
     否则又回到两处手工维护）；
  2. APP_VERSION 必须由 _read_manifest_version() 推导；
  3. 两个打包脚本都具备注入逻辑（缺一个，那条路径产出的包版本号就是错的）；
  4. 实际执行推导函数，读出的版本必须等于 manifest 的 version。
"""
import ast
import io
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "src" / "pkg" / "fn-fail2ban" / "manifest"
SERVER = ROOT / "src" / "pkg" / "fn-fail2ban" / "app" / "bin" / "server.py"
MAKE_PACKAGE = ROOT / "tools" / "make_package.py"
BUILD_FPK = ROOT / "tools" / "build_fpk.py"

PLACEHOLDER = "0.0.0+source"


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

    # 1) 推导链
    if "def _read_manifest_version():" not in src:
        problems.append("server.py 缺少 _read_manifest_version()")
    if "APP_VERSION = _read_manifest_version() or FALLBACK_VERSION" not in src:
        problems.append("APP_VERSION 没有由 _read_manifest_version() 推导")

    # 2) 占位值
    m = re.search(r'^FALLBACK_VERSION\s*=\s*"([^"]+)"', src, re.M)
    fallback = m.group(1) if m else ""
    if not fallback:
        problems.append("server.py 里找不到 FALLBACK_VERSION")
    elif fallback != PLACEHOLDER:
        problems.append(
            "FALLBACK_VERSION 应为占位值 %s（由打包注入），实际是 %s —— "
            "写死具体版本号等于又变成两处手工维护" % (PLACEHOLDER, fallback))

    # 3) 两个打包脚本都要能注入
    for path, label in ((MAKE_PACKAGE, "make_package.py"),
                        (BUILD_FPK, "build_fpk.py")):
        text = path.read_text(encoding="utf-8")
        if "def inject_fallback_version(" not in text:
            problems.append("%s 缺少 inject_fallback_version()" % label)
        if "FALLBACK_VERSION" not in text:
            problems.append("%s 没有替换 FALLBACK_VERSION 的代码" % label)

    # 4) 真跑一遍推导
    actual = ""
    try:
        tree = ast.parse(src)
        node = next((n for n in tree.body
                     if isinstance(n, ast.FunctionDef)
                     and n.name == "_read_manifest_version"), None)
        if node is None:
            problems.append("AST 里找不到 _read_manifest_version")
        else:
            code = ast.get_source_segment(src, node)
            wrapper = ("import os\n"
                       "def _probe(__file__):\n"
                       + "\n".join("    " + ln for ln in code.splitlines())
                       + "\n    return _read_manifest_version()\n")
            ns = {}
            exec(compile(wrapper, "<probe>", "exec"), ns)
            actual = ns["_probe"](str(SERVER))
    except Exception as exc:  # noqa: BLE001
        problems.append("执行推导函数失败：%r" % (exc,))

    if actual and mv and actual != mv:
        problems.append("推导出的版本 %s 与 manifest 的 %s 不一致" % (actual, mv))

    print("manifest version   : %s" % (mv or "(缺)"))
    print("FALLBACK（源码）    : %s" % (fallback or "(缺)"))
    print("推导得到的版本     : %s" % (actual or "(未取到)"))
    for p in problems:
        print("FAIL " + p)
    print("RESULT: %s" % ("PASS" if not problems else "FAIL"))
    return 0 if not problems else 1


if __name__ == "__main__":
    sys.exit(main())

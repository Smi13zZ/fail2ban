#!/usr/bin/env python3
"""一条命令跑齐全部本地闸门，顺序与 CI 完全一致。

「本地过了」和「CI 过了」要是同一件事，两边就必须跑同一串命令、同一个顺序。
所以 CI 的每一步都从这里能跑到的闸门里挑，反过来新加的闸门也要在这里补一行。

    python tools/preflight.py            # 全跑
    python tools/preflight.py --list     # 只列出会跑哪些闸门
    python tools/preflight.py --quick    # 跳过需要 node 的步骤

退出码为失败的闸门数（0 = 全绿）。
"""
import argparse
import os
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import _gatelib as G  # noqa: E402

PY = sys.executable
TOOLS = os.path.join(G.ROOT, "tools")


def run(argv, cwd=None):
    """跑子进程，输出固定按 UTF-8 解码。

    text=True 用的是系统区域编码：Windows 上那是 GBK，而闸门输出是 UTF-8 中文，
    读取线程会死在 UnicodeDecodeError 上，子进程的 stderr 于是整段丢失 ——
    失败的闸门反而什么原因都不显示。
    """
    if not os.path.isfile(argv[0]) and not shutil.which(argv[0]):
        return None, "", "找不到可执行文件：%s" % argv[0], -1
    try:
        proc = subprocess.run(argv, cwd=cwd or G.ROOT, capture_output=True,
                              text=True, encoding="utf-8", errors="replace", timeout=600)
    except subprocess.TimeoutExpired:
        return None, "", "超时（600 秒）", -1
    return proc, proc.stdout or "", proc.stderr or "", proc.returncode


class Gate:
    def __init__(self, title, argv):
        self.title = title
        self.argv = argv
        self.failed = False
        self.skipped = False
        self.detail = ""


def build_gates(node, quick):
    gates = [
        # 先跑结构检查的自测：闸门本身如果被改坏了，后面的全绿没有意义
        Gate("结构检查自测（变异样本）",
             [PY, os.path.join(TOOLS, "check_structure.py"), "--self-test"]),
        Gate("结构检查（缩进跑偏 / 未定义名字 / 死读属性）",
             [PY, os.path.join(TOOLS, "check_structure.py")]),
        Gate("Python 编译", [PY, "-m", "compileall", "-q", G.BIN]),
        # 版本号在 manifest 与 server.py 两处维护，只改一处会打出「包名新、
        # 自报旧」的包，本机检查更新会永远认为自己落后一个版本。
        Gate("版本号一致性", [PY, os.path.join(TOOLS, "check_version.py")]),
        # manifest 混进 CRLF 会让 CI 拼出带 \r 的产物文件名，test -f 因此失败；
        # 那类失败只出现在 CI 上（本地脚本自己拼路径），很难一眼看出。
        Gate("manifest 行尾", [PY, os.path.join(TOOLS, "check_eol.py")]),
        Gate("i18n 自测（变异样本）",
             [PY, os.path.join(TOOLS, "check_i18n.py"), "--self-test"]),
        Gate("i18n 字典一致性", [PY, os.path.join(TOOLS, "check_i18n.py")]),
        Gate("CSS 与静态资源", [PY, os.path.join(TOOLS, "check_css.py")]),
        Gate("文档链接与图片", [PY, os.path.join(TOOLS, "check_docs.py")]),
        # 升级遮罩的阶段收敛：阶段只前进 / attempt 隔离 / 不用安装响应画进度。
        # 这三条是「更新完卡在遮罩里」的直接成因，纯静态即可判定。
        Gate("升级阶段收敛", [PY, os.path.join(TOOLS, "check_update_mono.py")]),
        # 收尾不能只靠 location.reload()：手机 App 的 webview 会静默拦下它。
        # 这道变异测试确认上一条闸门真能抓到「退回只调 reload」。
        Gate("升级收尾自测（变异样本）",
             [PY, os.path.join(TOOLS, "test_update_gate_mutants.py")]),
        # Release 正文的 Markdown 渲染器：排版那条是功能，安全那条是防线
        # （正文是外网拉回来的，先渲染再清理会在 onerror= / javascript: 上漏）。
        # 它是 node 脚本，用 Node 跑，不是 Python。
        Gate("Markdown 渲染器",
             [node or "node", os.path.join(TOOLS, "test_md.js")]),
        # 一键升级的后端验收：打桩网络与安装器，把 .part / 原子改名 / 错误码 /
        # 回滚包查找 / attempt 递增 / busy 判定真跑一遍。这些都不在语法检查的
        # 覆盖范围内，而任何一条错都会让升级失败时没有任何反馈。
        Gate("一键升级后端验收", [PY, os.path.join(TOOLS, "test_update_flow.py")]),
        # 监控文件清单对齐：fail2ban 只展开一次通配符，之后不再看目录。
        # 这段逻辑全是「按集合做差再增删」，写错了不报错、只会静默少监控一个文件，
        # 所以连带变异测试一起跑（确认用例真能抓到回退）。
        Gate("监控文件对齐", [PY, os.path.join(TOOLS, "test_logwatch.py")]),
        Gate("监控文件对齐自测（变异样本）",
             [PY, os.path.join(TOOLS, "test_logwatch_mutants.py")]),
        Gate("备份恢复回归", [PY, os.path.join(TOOLS, "test_backup_restore.py")]),
        # 目录改名（backup -> backups）与归档从 @appshare 挪到 @appdata 的迁移。
        # 迁移只在「旧目录存在且新目录不存在」时跑一次，写错的表现是升级后
        # 历史备份凭空消失或重复出现，都不会报错 —— 所以单独锁一条。
        Gate("备份目录迁移", [PY, os.path.join(TOOLS, "test_backup_migration.py")]),
    ]
    if quick:
        return gates
    gates.insert(4, Gate("前端 JS 语法与反查表", [PY, os.path.join(TOOLS, "check_web.py")]))
    return gates


def main(argv=None):
    G.setup_stdio()
    parser = argparse.ArgumentParser(description="跑齐本地闸门")
    parser.add_argument("--list", action="store_true", help="只列出闸门")
    parser.add_argument("--quick", action="store_true", help="跳过需要 node 的步骤")
    args = parser.parse_args(argv)

    node = "" if args.quick else G.find_node()
    if node:
        os.environ["DSH_NODE"] = node
    gates = build_gates(node, args.quick)

    if args.list:
        for gate in gates:
            print("  " + gate.title)
        return 0

    print("Python：%s" % sys.version.split()[0])
    print("node  ：%s" % (node or "未找到（前端语法检查会因此失败，不算通过）"))
    # 升级遮罩那道闸门要读 PNG 的 alpha 通道核对图标圆角，需要 Pillow。
    # 本机装过、CI 默认没装 —— 这个差异会让「本地全绿、CI 红」，在 CI 上
    # 表现为一句「没有 Pillow，无法核对图标圆角」，与代码改动毫无关系。
    try:
        import PIL  # noqa: F401
        print("Pillow：%s" % getattr(PIL, "__version__", "已安装"))
    except ImportError:
        print("Pillow：未安装 —— 升级遮罩闸门会因此失败（pip install pillow）")
    print("")

    failures = []
    for gate in gates:
        print("== %s" % gate.title)
        proc, out, err, code = run(gate.argv)
        lines = [line for line in out.strip().splitlines() if line.strip()]
        if code == 0:
            # 通过也要把警告打出来：一条被悄悄吞掉的警告，下一次就会变成故障。
            for line in lines:
                if line.startswith("WARN"):
                    print("   " + line)
            tail = [line for line in lines if line.startswith("RESULT:")] or lines[-1:]
            for line in tail:
                print("   " + line)
            print("   ok")
            continue
        gate.failed = True
        failures.append(gate.title)
        print("   FAILED（退出码 %s）" % code)
        # 把子进程自己的结论行优先打出来，比一屏 traceback 有用得多
        important = [line for line in lines
                     if line.startswith(("FAIL", "RESULT", "WARN"))] or lines[-8:]
        for line in important[:20]:
            print("   " + line)
        for line in err.strip().splitlines()[-8:]:
            print("   ! " + line)

    print("")
    if failures:
        print("失败的闸门：")
        for title in failures:
            print("  - " + title)
        print("RESULT: FAIL")
        return 1
    print("全部 %d 道闸门通过" % len(gates))
    print("RESULT: PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
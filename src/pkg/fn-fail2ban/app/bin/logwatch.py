"""监控文件清单的自动对齐。

fail2ban 只在读到配置的那一刻把 logpath 的通配符展开成**具体文件名**，
之后再也不看目录。日志按天切、进程重启再切一个的场合（例如敲门网关），
展开结果会一直停在那一刻：

* 新切出来的文件没人读 —— 这段时间的日志等于没被防护；
* 被日志保留策略删掉的文件还挂在列表里，看着像在监控一个不存在的东西。

手动「重载配置」能对齐一次，但没人会天天点。这里按固定间隔做同一件事，
只动运行期状态（addlogpath / dellogpath），不写任何配置文件：

* **加**：当前该监控、但没在监控的文件；
* **删**：在监控、但磁盘上已经不存在的文件。

删除条件刻意只认「文件不存在」这一条。仍然存在、只是不再匹配通配符的文件
不动 —— 那可能是用户手动加的，删掉会把别人的防护静默关掉。
"""

from __future__ import annotations

import threading
import time

import f2b
import jailconf

# 检查间隔（秒）。日志按天切，一分钟足够及时；再密就是白跑 fail2ban-client。
INTERVAL = 60
# 单次对齐里最多增删多少条。异常配置（通配符匹配到几千个文件）不该把面板拖死。
MAX_CHANGES = 200

_stop = threading.Event()
_last = {"at": 0, "added": 0, "removed": 0, "error": None}


def last_result() -> dict:
    return dict(_last)


def reconcile(resolve) -> dict:
    """对齐一次。``resolve(name, raw_logpath, merged) -> [真实存在的文件]``。

    返回 {"added": [...], "removed": [...], "failed": [...], "error": str|None}。
    任何一步失败都只记录，不抛 —— 这个方法跑在后台线程里，抛出去等于线程没了。
    """
    result = {"added": [], "removed": [], "failed": [], "error": None}
    if not f2b.installed():
        result["error"] = "系统未安装 fail2ban"
        return result
    try:
        names = f2b.jail_names()
    except f2b.Fail2banError as exc:
        result["error"] = str(exc)
        return result
    if not names:
        return result

    merged, _ = jailconf.load_merged()
    for name in names:
        try:
            values = jailconf.options_to_values(jailconf.effective_jail(name, merged))
        except Exception:  # noqa: BLE001 - 单个 Jail 的配置坏掉不影响其它
            continue
        raw = str(values.get("logpath") or "").strip()
        if not raw:
            continue
        try:
            desired = resolve(name, raw, merged)
        except Exception as exc:  # noqa: BLE001 - 路径越界等问题只记录
            result["failed"].append("%s: %s" % (name, exc))
            continue
        if not desired:
            # 一个都解析不出来（文件还没生成、路径越界…）时什么都不要动：
            # 「期望集合为空」和「不知道期望是什么」看起来一样，但后者绝不该删东西。
            continue
        current = f2b.jail_logpaths(name)
        if current is None:
            result["failed"].append("%s: 读不到当前监控列表" % name)
            continue

        wanted = set(desired)
        have = set(current)
        for path in [item for item in desired if item not in have][:MAX_CHANGES]:
            ok, error = f2b.add_log_path(name, path)
            if ok:
                result["added"].append("%s -> %s" % (name, path))
            else:
                result["failed"].append("%s: 追加 %s 失败（%s）" % (name, path, error))
        # 只删「磁盘上已经不存在」的：仍然存在的可能是用户手动加的，删了等于
        # 悄悄替他关掉一处防护。
        for path in [item for item in current
                     if item not in wanted and not _exists(item)][:MAX_CHANGES]:
            ok, error = f2b.del_log_path(name, path)
            if ok:
                result["removed"].append("%s -> %s" % (name, path))
            else:
                result["failed"].append("%s: 移除 %s 失败（%s）" % (name, path, error))

    _last.update({
        "at": int(time.time()),
        "added": len(result["added"]),
        "removed": len(result["removed"]),
        "error": result["error"],
    })
    return result


def _exists(path: str) -> bool:
    import os
    try:
        return os.path.exists(path)
    except OSError:
        return False


def start(resolve, log=None) -> threading.Thread:
    """启动后台对齐线程。每轮全部包在 try 里：一轮出错不能让线程退出。"""

    def loop():
        while not _stop.is_set():
            try:
                summary = reconcile(resolve)
                if log and (summary["added"] or summary["removed"] or summary["failed"]):
                    parts = []
                    if summary["added"]:
                        parts.append("新增 %d" % len(summary["added"]))
                    if summary["removed"]:
                        parts.append("移除 %d" % len(summary["removed"]))
                    if summary["failed"]:
                        parts.append("失败 %d" % len(summary["failed"]))
                    log("监控文件对齐：" + "，".join(parts))
                    for line in (summary["added"] + summary["removed"]
                                 + summary["failed"])[:10]:
                        log("  " + line)
            except Exception as exc:  # noqa: BLE001 - 后台线程不能因异常退出
                if log:
                    log("监控文件对齐失败：%r" % (exc,))
            _stop.wait(INTERVAL)

    thread = threading.Thread(target=loop, name="f2b-logwatch", daemon=True)
    thread.start()
    return thread

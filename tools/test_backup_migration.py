"""验证 backup -> backups 目录改名与归档迁移。

三种场景：
  A. 旧目录有内容、新目录不存在  -> 应当全搬过去、旧目录消失
  B. 新目录已存在（搬过了）      -> 应当不搬、不覆盖
  C. 没有旧目录                  -> 什么都不做

另外验证 _clean_stored_directory 对「已固化的旧默认路径」的收敛。

跑法：python tools/test_backup_migration.py
工作目录固定在项目内 tmp/_migration_test，用完清理。
"""

import os
import shutil
import sys

PROJECT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORK = os.path.join(PROJECT, "tmp", "_migration_test")
BIN = os.path.join(PROJECT, "src", "pkg", "fn-fail2ban", "app", "bin")

#: POSIX 权限位只在 Linux/macOS 上有意义。Windows 的 chmod 只能改只读位，
#: os.stat 对普通文件恒报 0o666、目录恒报 0o777，拿它断言 700/600 是假信号。
POSIX = os.name == "posix"

# store.py 在 import 期读环境变量定路径，所以必须先设好再 import
os.environ["TRIM_PKGVAR"] = os.path.join(WORK, "var")
os.environ["TRIM_PKGETC"] = os.path.join(WORK, "etc")
os.environ["TRIM_APPDEST"] = os.path.join(WORK, "target")
sys.path.insert(0, BIN)

FAILS = []


def check(ok, label, detail=""):
    print(("  PASS  " if ok else "  FAIL  ") + label + (("  " + detail) if detail and not ok else ""))
    if not ok:
        FAILS.append(label)


def reset():
    if os.path.isdir(WORK):
        shutil.rmtree(WORK, ignore_errors=True)
    os.makedirs(os.environ["TRIM_PKGVAR"], exist_ok=True)
    os.makedirs(os.environ["TRIM_PKGETC"], exist_ok=True)


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)


def read(path):
    with open(path, "r", encoding="utf-8") as fh:
        return fh.read()


def run():
    reset()
    import store
    import backup

    legacy = store.LEGACY_BACKUP_DIR
    current = store.BACKUP_DIR

    print("[A] 旧目录有 3 个快照、新目录不存在")
    # 用 basename 比较：Windows 上是反斜杠，endswith("/backups") 会假失败
    check(os.path.basename(current) == "backups",
          "BACKUP_DIR 末段是 backups", current)
    check(os.path.basename(legacy) == "backup",
          "LEGACY_BACKUP_DIR 末段是单数 backup", legacy)

    for i in range(3):
        write(os.path.join(legacy, "50-fn-fail2ban.local.2026120%d-0000.bak" % i), "snap%d" % i)

    store.migrate_backup_dir()
    check(not os.path.isdir(legacy), "旧目录已删除")
    check(os.path.isdir(current), "新目录已建立")
    names = sorted(os.listdir(current))
    check(len(names) == 3, "3 个快照都搬过来了", repr(names))
    check(read(os.path.join(current, names[0])).startswith("snap"),
          "内容原样搬过来", read(os.path.join(current, names[0]))[:20])

    print("[B] 再跑一次 migrate（新目录已存在）")
    write(os.path.join(current, "extra.bak"), "newer")
    store.migrate_backup_dir()
    names = sorted(os.listdir(current))
    check("extra.bak" in names, "新目录里已有的文件没被动", repr(names))
    check(len(names) == 4, "没有重复搬运", repr(names))

    print("[C] 没有旧目录时什么都不做")
    reset()
    store.migrate_backup_dir()
    check(not os.path.isdir(current), "不该凭空建出新目录")
    check(not os.path.isdir(legacy), "不该建出旧目录")

    print("[D] ensure_dirs 会先迁移再建目录")
    reset()
    write(os.path.join(legacy, "a.bak"), "A")
    store.ensure_dirs()
    check(os.path.isdir(current), "ensure_dirs 建出了新目录")
    check(not os.path.isdir(legacy), "旧目录已被迁移逻辑清掉")
    check(os.listdir(current) == ["a.bak"], "快照在新目录里", repr(os.listdir(current)))

    print("[E] 目录固定：resolve_directory 无视 settings 里的 directory")
    import backup as B
    # 目录固定后不再有「收敛旧路径」这一步，改成断言「怎么传都不会变」。
    for given in ("/vol1/@appshare/fn-fail2ban/backup",
                  os.path.join(store.VAR_DIR, "backup"),
                  "/vol2/1000/mybackup",
                  "/tmp/somewhere",
                  ""):
        got = B.resolve_directory({"directory": given})
        check(os.path.normpath(got) == os.path.normpath(current),
              "settings.directory=%r 被忽略" % (given,), got)

    print("[E2] save_settings 不接受 directory，并把它清成空串")
    saved = B.save_settings({"directory": "/tmp/evil", "keep": 5})
    check(saved["directory"] == "", "落盘时 directory 被清空", repr(saved["directory"]))
    check(saved["keep"] == 5, "其它字段照常保存", repr(saved.get("keep")))
    on_disk = store.read_json(B.SETTINGS_FILE) or {}
    check(on_disk.get("directory") == "", "文件里也是空串", repr(on_disk.get("directory")))
    check(not os.path.isdir("/tmp/evil"), "没有在指定位置建目录")

    print("[F] default_directory 不再指向 @appshare")
    d = B.default_directory()
    check("@appshare" not in d, "默认目录不含 @appshare", d)
    check(os.path.basename(d) == "backups", "默认目录末段是 backups", d)
    check(os.path.normpath(d) == os.path.normpath(current),
          "默认目录就是 store.BACKUP_DIR", "%s vs %s" % (d, current))

    print("[G] 归档与快照共用同一目录、靠文件名区分")
    check(B.BACKUP_SUBDIR == "backups", "BACKUP_SUBDIR = backups", B.BACKUP_SUBDIR)
    check(os.path.basename(current) == B.BACKUP_SUBDIR,
          "归档目录 == 快照目录", "%s / %s" % (current, B.BACKUP_SUBDIR))
    check(B.LEGACY_SHARE_SUBDIR == "backup", "旧共享子目录仍是单数", B.LEGACY_SHARE_SUBDIR)

    print("[H] storage.snapshot_dir 与 store.BACKUP_DIR 一致")
    import storage
    check(storage.snapshot_dir(store.VAR_DIR) == store.BACKUP_DIR,
          "两处路径一致（防止存储页统计空目录）",
          "%s vs %s" % (storage.snapshot_dir(store.VAR_DIR), store.BACKUP_DIR))
    # LAYOUT 里的相对路径也要对上
    laid_out = [row for row in storage.LAYOUT if row[0] == "backup_dir"][0]
    check(laid_out[2] == ("backups",), "storage.LAYOUT 用的是 backups", repr(laid_out[2]))

    print("[I] 迁移后目录权限收紧到 700，快照收紧到 600")
    reset()
    write(os.path.join(legacy, "x.bak"), "X")
    if POSIX:
        os.chmod(os.path.join(legacy, "x.bak"), 0o755)   # 旧文件带着执行位
    store.ensure_dirs()
    import stat as statmod
    if POSIX:
        dmode = statmod.S_IMODE(os.stat(current).st_mode)
        check(dmode == 0o700, "新目录是 700 而非 umask 给的 755", oct(dmode))
        fmode = statmod.S_IMODE(os.stat(os.path.join(current, "x.bak")).st_mode)
        check(fmode == 0o600, "搬过来的 .bak 是 600", oct(fmode))
    else:
        # Windows 的 chmod 只有只读位语义，os.stat 一律报 0o666/0o777，
        # 断言 POSIX 权限位在这里没有意义。真机（Linux）上跑才有结论。
        check(os.path.isfile(os.path.join(current, "x.bak")),
              "文件已搬过来（权限断言在 Windows 上跳过）")

    print("[I2] 新目录里已有 700 的 .bak（26.12.29 的遗留）也会被收紧")
    reset()
    os.makedirs(current, exist_ok=True)
    legacy_bak = os.path.join(current, "stale.bak")
    write(legacy_bak, "old")
    if POSIX:
        os.chmod(legacy_bak, 0o700)
        store.ensure_dirs()      # 每次启动都跑，不只是搬迁那一次
        m = statmod.S_IMODE(os.stat(legacy_bak).st_mode)
        check(m == 0o600, "遗留的 700 .bak 被改成 600", oct(m))
    else:
        check(True, "权限断言在 Windows 上跳过")

    print("[I3] 同目录里的 *.tar.gz 不会被快照逻辑动到")
    reset()
    os.makedirs(current, exist_ok=True)
    tgz = os.path.join(current, "fn-fail2ban-manual-20260101-000000.tar.gz")
    write(tgz, "arch")
    if POSIX:
        os.chmod(tgz, 0o644)
    store.ensure_dirs()
    if POSIX:
        m = statmod.S_IMODE(os.stat(tgz).st_mode)
        check(m == 0o644, "归档权限由 backup.py 管，store 不碰", oct(m))
    else:
        check(True, "权限断言在 Windows 上跳过")

    print("[J] 新建归档是 600，不是 umask 给的 644")
    reset()
    store.ensure_dirs()
    write(store.PREFS_FILE, '{"theme":"auto"}')
    res = B.create_backup("manual")
    arch = res["path"]
    check(os.path.isfile(arch), "归档已生成", arch)
    if POSIX:
        amode = statmod.S_IMODE(os.stat(arch).st_mode)
        check(amode == 0o600, "归档权限 600", oct(amode))
    else:
        check(True, "归档权限断言在 Windows 上跳过")
    check(os.path.basename(os.path.dirname(arch)) == "backups",
          "归档落在 backups 下", arch)

    print("[K] migrate_archives 每次都会收紧已有归档的权限")
    reset()
    store.ensure_dirs()
    write(store.PREFS_FILE, '{"theme":"auto"}')
    res = B.create_backup("manual")
    arch = res["path"]
    if POSIX:
        os.chmod(arch, 0o644)            # 模拟 26.12.29 搬过来的遗留
        B.migrate_archives()
        m = statmod.S_IMODE(os.stat(arch).st_mode)
        check(m == 0o600, "遗留的 644 归档被改成 600", oct(m))
    else:
        check(True, "权限断言在 Windows 上跳过")

    print("[L] lastStatus 里的旧路径被改写成新位置")
    cleaned = B._clean_last_status({
        "ok": True,
        "message": "已备份到 /vol1/@appshare/fn-fail2ban/backup",
        "name": "fn-fail2ban-manual-20261111-162838.tar.gz",
    })
    check("/@appshare/" not in cleaned["message"],
          "旧共享路径已被替换", cleaned["message"])
    check(os.path.basename(cleaned["message"].replace("\\", "/")) == "backups",
          "改成了新目录", cleaned["message"])
    check(cleaned["ok"] is True, "没有把成功改成失败")
    check(B._clean_last_status(None) is None, "None 原样返回")
    check(B._clean_last_status("x") == "x", "非 dict 原样返回")

    print("[M] 改写过的 lastStatus 必须写回磁盘")
    # 26.12.30 的实测 bug：只在内存里改，面板每次读到的还是文件里那句旧路径。
    reset()
    store.ensure_dirs()
    store.atomic_write_json(B.SETTINGS_FILE, {
        "enabled": True,
        "directory": "/vol1/@appshare/fn-fail2ban/backup",
        "intervalHours": 24,
        "keep": 7,
        "includeNotifications": True,
        "lastAttemptAt": 1,
        "lastSuccessAt": 1,
        "lastStatus": {"ok": True,
                       "message": "已备份到 /vol1/@appshare/fn-fail2ban/backup",
                       "name": "x.tar.gz", "time": 1},
    })
    loaded = B.load_settings()
    check("/@appshare/" not in (loaded.get("lastStatus") or {}).get("message", ""),
          "内存里已改写", (loaded.get("lastStatus") or {}).get("message"))
    on_disk = store.read_json(B.SETTINGS_FILE) or {}
    disk_msg = (on_disk.get("lastStatus") or {}).get("message", "")
    check("/@appshare/" not in disk_msg, "磁盘上也改写了", disk_msg)
    check(on_disk.get("directory") == "", "磁盘上的 directory 也清空了",
          repr(on_disk.get("directory")))
    # 二次读取必须稳定（不能每次都改写、每次都不一样）
    again = B.load_settings()
    check((again.get("lastStatus") or {}).get("message") == disk_msg,
          "二次读取结果稳定")

    if os.path.isdir(WORK):
        shutil.rmtree(WORK, ignore_errors=True)

    print()
    if FAILS:
        print("%d FAIL" % len(FAILS))
        for f in FAILS:
            print("  - " + f)
        return 1
    print("ALL PASS")
    return 0


if __name__ == "__main__":
    sys.exit(run())

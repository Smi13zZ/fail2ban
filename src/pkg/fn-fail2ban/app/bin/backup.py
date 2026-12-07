"""配置自动备份。

把本应用托管的配置快照打包成 tar.gz，可写入 fnOS 存储空间（/vol1、/vol2 …），
便于用户直接通过「文件管理」取走或归档。仅使用标准库。
"""

from __future__ import annotations

import glob
import io
import json
import os
import re
import shutil
import socket
import stat
import tarfile
import threading
import time

import f2b
import jailconf
import notify
import store

SETTINGS_FILE = os.path.join(store.VAR_DIR, "backup.json")
APP_FOLDER_NAME = "fn-fail2ban"
#: 归档备份（用户可见的 tar.gz）落点。与另外三个产品线的目录名对齐：
#: 都是 ``backups``（复数），而内部快照目录也用同一套命名。
#: 注意它与 store.BACKUP_DIR 指向**同一个** ``<var>/backups``：一个是归档，
#: 一个是 *.bak 快照，两类文件靠文件名区分，不靠目录区分。
BACKUP_SUBDIR = "backups"
ARCHIVE_PREFIX = APP_FOLDER_NAME
APPSHARE_NAME = "@appshare"
CHECK_INTERVAL = 600          # 调度线程轮询间隔（秒）
DEFAULT_KEEP = 10

DEFAULT_SETTINGS = {
    "enabled": False,
    "directory": "",          # 空 = 应用数据目录
    "intervalHours": 24,
    "keep": DEFAULT_KEEP,
    "includeNotifications": True,
    "lastAttemptAt": 0,
    "lastSuccessAt": 0,
    "lastStatus": None,       # {"ok": bool, "message": str, "time": int, "name": str}
}

# 不允许作为备份目标的系统目录（防止误覆盖系统文件）
FORBIDDEN_PREFIXES = ("/etc", "/usr", "/bin", "/sbin", "/lib", "/boot",
                      "/dev", "/proc", "/sys", "/run", "/var/lib")


# ---------------------------------------------------------------------------
# 设置
# ---------------------------------------------------------------------------

def load_settings() -> dict:
    stored = store.read_json(SETTINGS_FILE)
    settings = dict(DEFAULT_SETTINGS)
    if isinstance(stored, dict):
        for key, value in stored.items():
            if key in settings:
                settings[key] = value
    try:
        settings["intervalHours"] = max(1, min(int(settings.get("intervalHours") or 24), 720))
    except (TypeError, ValueError):
        settings["intervalHours"] = 24
    try:
        settings["keep"] = max(1, min(int(settings.get("keep") or DEFAULT_KEEP), 200))
    except (TypeError, ValueError):
        settings["keep"] = DEFAULT_KEEP
    settings["directory"] = _clean_stored_directory(settings.get("directory"))
    settings["lastStatus"] = _clean_last_status(settings.get("lastStatus"))
    return settings


def _clean_last_status(status):
    """把 lastStatus 里指向旧默认位置的路径改写成当前默认位置。

    升级后「备份设置」页会显示上一轮的结果，里面那句「已备份到
    /vol1/@appshare/fn-fail2ban/backup」已经不再成立 —— 目录被搬走并删掉了。
    留着它等于告诉用户去一个不存在的地方找备份。只改写路径，不假装那次成功
    变成了失败。
    """
    if not isinstance(status, dict):
        return status
    out = dict(status)
    message = out.get("message")
    if isinstance(message, str) and message:
        # 按正则找旧路径，不依赖 legacy_share_directory()：那个要真的 glob 到
        # 挂载点，在数据盘离线的机器上返回空，替换就悄悄失效了。
        current = default_directory()
        out["message"] = _LEGACY_SHARE_RE_LOOSE.sub(
            lambda m: current if current else m.group(0), message)
    return out


def _clean_stored_directory(raw) -> str:
    """把一个「已固化的备份目录」收敛回空串（= 跟随默认）。

    26.12.30 改了默认落点并把目录名从 ``backup`` 换成 ``backups``。老用户若
    在面板里点过一次保存，draft 里那份**解析后**的旧路径就会被写进 backup.json，
    升级后备份继续往共享区写 —— 默认值改了、行为没改，比不改还糟。

    所以这里把「指向旧默认位置」的值当成空串处理：语义上它本来就是「跟随默认」，
    只是当年被固化了。真正的自定义路径（用户自己选的别的目录）原样保留。
    """
    text = (raw or "").strip() if isinstance(raw, str) else ""
    if not text:
        return ""
    normalized = _normalize_for_check(text)
    # 旧默认位置在共享区，形如 /vol<N>/@appshare/fn-fail2ban/backup。
    # 这里按正则认，不依赖 volume_roots()：那玩意要真的 glob 到挂载点，
    # 在测试环境或把数据盘拔掉的机器上会返回空，于是这条收敛就悄悄失效了。
    if _LEGACY_SHARE_RE.match(normalized):
        return ""
    if normalized == _normalize_for_check(os.path.join(store.VAR_DIR, LEGACY_SHARE_SUBDIR)):
        return ""
    return text


def _normalize_for_check(path: str) -> str:
    """统一分隔符后再比较，便于在非 POSIX 平台上验证同一套规则。"""
    return os.path.normpath(path).replace("\\", "/")


def validate_directory(raw: str) -> tuple[str, str | None]:
    """校验备份目录，返回 (规范化路径, 错误信息)。"""
    text = (raw or "").strip()
    if not text:
        return "", None
    if not os.path.isabs(text):
        return text, "备份目录必须是绝对路径"

    resolved = os.path.normpath(os.path.abspath(text))
    if "/" in (_normalize_for_check(text), _normalize_for_check(resolved)):
        return resolved, "不能直接使用根目录作为备份目录"

    for candidate in (text, resolved):
        normalized = _normalize_for_check(candidate)
        for prefix in FORBIDDEN_PREFIXES:
            if normalized == prefix or normalized.startswith(prefix + "/"):
                return resolved, f"不允许使用系统目录 {prefix} 作为备份目标"
    return resolved, None


def save_settings(updates: dict) -> dict:
    settings = load_settings()
    if "enabled" in updates:
        settings["enabled"] = bool(updates["enabled"])
    if "includeNotifications" in updates:
        settings["includeNotifications"] = bool(updates["includeNotifications"])
    if "directory" in updates:
        resolved, error = validate_directory(str(updates.get("directory") or ""))
        if error:
            raise ValueError(error)
        # 与当前默认位置一致时存空串，保持“跟随默认”的语义。
        # 面板会把已解析的路径预填进输入框，用户点一次保存就把它固化下来，
        # 之后调整默认目录（例如应用改名）也带不动这些用户了。
        settings["directory"] = "" if resolved == default_directory() else resolved
    for key, low, high in (("intervalHours", 1, 720), ("keep", 1, 200)):
        if key in updates:
            try:
                settings[key] = max(low, min(int(updates[key]), high))
            except (TypeError, ValueError):
                pass
    store.ensure_dirs()
    store.atomic_write_json(SETTINGS_FILE, settings)
    return settings


def volume_roots() -> list[str]:
    """fnOS 的存储空间挂载点，形如 /vol1、/vol2。"""
    return sorted(path for path in glob.glob("/vol[0-9]*") if os.path.isdir(path))


def default_directory() -> str:
    """默认备份目录：应用数据目录下的 ``backups``。

    这里刻意**不用** ``@appshare``。共享区对 Administrators 组是敞开读的
    （/vol1 以 trimacl 挂载，权限位会被绕过），而备份是恢复用的中间产物，
    不属于「用户要用的文件」。放在 @appdata 还有个直接好处：fnOS 卸载时
    刻意保留它，重装后历史备份还在。

    目录名与另外三个产品线一致（``backups``），且与配置快照目录
    ``store.BACKUP_DIR`` 是同一个 —— 归档（``*.tar.gz``）与快照（``*.bak``）
    靠文件名区分，不需要两个目录。
    """
    return os.path.join(store.VAR_DIR, BACKUP_SUBDIR)


#: 26.12.30 之前归档备份落在共享区的 ``backup``（单数）。
#: 这是历史事实，不能跟着 BACKUP_SUBDIR 一起改名，否则迁移找不到旧文件。
LEGACY_SHARE_SUBDIR = "backup"

#: 旧默认落点的形态：/vol<N>/@appshare/<app>/backup。
#: 用正则而不是拼字符串，是因为判断「这条已存路径是不是当年的默认值」不该
#: 依赖挂载点当前是否还在 —— 数据盘暂时离线时，收敛逻辑仍应生效。
_LEGACY_SHARE_RE = re.compile(
    r"^/vol[0-9]+/" + re.escape(APPSHARE_NAME) + r"/" + re.escape(APP_FOLDER_NAME)
    + r"/" + re.escape(LEGACY_SHARE_SUBDIR) + r"$"
)

#: 同一形态，但用于在一段普通文本里找出旧路径（lastStatus 的提示语）。
_LEGACY_SHARE_RE_LOOSE = re.compile(
    r"/vol[0-9]+/" + re.escape(APPSHARE_NAME) + r"/" + re.escape(APP_FOLDER_NAME)
    + r"/" + re.escape(LEGACY_SHARE_SUBDIR) + r"(?![A-Za-z0-9_./-])"
)


def legacy_share_directory() -> str:
    """26.12.30 之前归档备份的默认落点（共享区）。

    只在迁移旧文件时用。用户若在设置里显式选了某个目录，那不在这里的管辖范围。
    """
    volumes = volume_roots()
    root = "/vol1" if "/vol1" in volumes else (volumes[0] if volumes else "")
    if not root:
        return ""
    return os.path.join(root, APPSHARE_NAME, APP_FOLDER_NAME, LEGACY_SHARE_SUBDIR)


def resolve_directory(settings: dict | None = None) -> str:
    settings = settings or load_settings()
    raw = (settings.get("directory") or "").strip()
    return raw if raw else default_directory()


def migrate_archives() -> int:
    """把旧默认位置（共享区）里的归档搬进新的默认位置，返回搬动个数。

    只搬 ``ARCHIVE_PREFIX-*.tar.gz``，不碰别的文件 —— 那个共享目录整块由本应用
    拥有，但保守一点没有坏处。遇到同名文件就跳过：新的那份是后来生成的，不能让
    旧文件把它覆盖掉。

    搬完把空掉的旧目录删掉。删不掉（还有别的文件）就留着，不报错 —— 一个历史
    目录不该让启动流程失败。

    搬完再统一收紧权限，这一步**每次都做**：26.12.29 那一版搬归档时还没 chmod，
    现场因此留下 644 的 tar.gz；只在新搬那一次 chmod 的话它们永远不会被动到。
    """
    moved = _move_legacy_archives()
    _tighten_archive_modes()
    return moved


def _move_legacy_archives() -> int:
    legacy = legacy_share_directory()
    if not legacy or not os.path.isdir(legacy):
        return 0
    target = resolve_directory({"directory": ""})
    if os.path.abspath(legacy) == os.path.abspath(target):
        return 0
    try:
        os.makedirs(target, exist_ok=True)
    except OSError:
        return 0
    moved = 0
    for path in glob.glob(os.path.join(legacy, f"{ARCHIVE_PREFIX}-*.tar.gz")):
        name = os.path.basename(path)
        dest = os.path.join(target, name)
        if os.path.exists(dest):
            continue
        try:
            os.replace(path, dest)
            moved += 1
        except OSError:
            try:
                shutil.copy2(path, dest)
                os.unlink(path)
                moved += 1
            except OSError:
                continue
    if moved:
        # 旧目录整棵（含 fn-fail2ban 这一层）在搬空后应当一起消失，
        # 否则「应用文件」里会一直挂着一个空目录。
        for candidate in (legacy, os.path.dirname(legacy)):
            try:
                os.rmdir(candidate)
            except OSError:
                break

    return moved


def _tighten_archive_modes() -> None:
    """把当前备份目录里的归档统一成 600。

    归档里有 prefs（含 updateToken 字段）与托管配置，tarfile 按 0666&~umask 建
    文件，不显式收紧就是 644。每次启动都过一遍，历史遗留也跟着修好。
    """
    directory = resolve_directory({"directory": ""})
    for path in glob.glob(os.path.join(directory, f"{ARCHIVE_PREFIX}-*.tar.gz")):
        try:
            if stat.S_IMODE(os.stat(path).st_mode) == 0o600:
                continue
        except OSError:
            continue
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def list_locations(roots: list[str] | None = None) -> list[dict]:
    """列出可选的备份位置：默认位置 + fnOS 存储空间及其共享文件夹。"""
    items = [{
        "path": "",
        "kind": "default",
        "label": f"默认（{default_directory()}）",
        "defaultDir": default_directory(),
    }]
    for volume in (volume_roots() if roots is None else roots):
        if not os.path.isdir(volume):
            continue
        items.append({
            "path": volume,
            "kind": "volume",
            "label": f"{volume}（存储空间根目录）",
            "volume": volume,
        })
        try:
            entries = sorted(os.listdir(volume))
        except OSError:
            continue
        for entry in entries:
            full = os.path.join(volume, entry)
            if entry.startswith(".") or not os.path.isdir(full):
                continue
            items.append({
                "path": full,
                "kind": "share",
                "label": f"{entry}  （位于 {volume}）",
                "name": entry,
                "volume": volume,
            })
    return items


# ---------------------------------------------------------------------------
# 备份
# ---------------------------------------------------------------------------

def _add_text(tar: tarfile.TarFile, arcname: str, text: str) -> None:
    data = text.encode("utf-8")
    info = tarfile.TarInfo(arcname)
    info.size = len(data)
    info.mtime = int(time.time())
    info.mode = 0o600
    tar.addfile(info, io.BytesIO(data))


def _our_filters() -> list[str]:
    paths = []
    for name in store.read_custom_filters():
        _, local = jailconf.filter_paths(name)
        if os.path.isfile(local):
            paths.append(local)
    return paths


def create_backup(reason: str = "manual") -> dict:
    """生成一份备份快照并做轮转，返回结果描述。"""
    settings = load_settings()
    directory = resolve_directory(settings)
    os.makedirs(directory, exist_ok=True)

    stamp = time.strftime("%Y%m%d-%H%M%S")
    name = f"{ARCHIVE_PREFIX}-{reason}-{stamp}.tar.gz"
    path = os.path.join(directory, name)
    partial = path + ".part"

    info = f2b.info()
    meta = {
        "app": APP_FOLDER_NAME,
        "appVersion": _app_version(),
        "fail2banVersion": info.get("version"),
        "reason": reason,
        "createdAt": int(time.time()),
        "hostname": socket.gethostname(),
    }

    try:
        with tarfile.open(partial, "w:gz") as tar:
            _add_text(tar, "manifest.json",
                      json.dumps(meta, ensure_ascii=False, indent=2) + "\n")
            if os.path.isfile(jailconf.MANAGED_FILE):
                tar.add(jailconf.MANAGED_FILE,
                        arcname=f"jail.d/{os.path.basename(jailconf.MANAGED_FILE)}")
            for filter_path in _our_filters():
                tar.add(filter_path, arcname=f"filter.d/{os.path.basename(filter_path)}")
            if os.path.isfile(store.PREFS_FILE):
                tar.add(store.PREFS_FILE, arcname="prefs.json")
            if settings.get("includeNotifications") and os.path.isfile(notify.SETTINGS_FILE):
                tar.add(notify.SETTINGS_FILE, arcname="notifications.json")
        os.replace(partial, path)
    except BaseException:
        try:
            os.unlink(partial)
        except OSError:
            pass
        raise

    # 归档里有 prefs（含 updateToken 字段）与托管配置。tarfile 按 0666&~umask
    # 建文件，不改的话是 0644 —— 与目录 0700 摆在一起自相矛盾，而且一旦归档
    # 落在用户可读的共享区就等于把配置公开。显式收紧，不依赖 umask。
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass

    removed = prune(settings)
    size = os.path.getsize(path)
    result = {
        "ok": True,
        "name": name,
        "path": path,
        "size": size,
        "removed": removed,
        "message": f"已备份到 {directory}",
        # language-neutral result fields; the panel renders these itself so the
        # English UI never shows the Chinese message above
        "resultKind": "backedUp",
        "directory": directory,
        "time": int(time.time()),
    }
    _record(result)
    return result


def _app_version() -> str:
    """备份归档里记的「当时是哪个版本」。

    设备上 TRIM_APPDEST 指向 /vol1/@appcenter/<app>，外层 manifest 不在它里面 ——
    只按 APP_DIR 的上一级找，这条永远读不到文件，归档里的版本号会一直是
    "unknown"。先试 fnOS 的登记点 /var/apps/<app>/manifest。
    """
    candidates = [
        "/var/apps/%s/manifest" % APP_FOLDER_NAME,
        os.path.join(os.path.dirname(store.APP_DIR.rstrip("/")), "manifest"),
        os.path.join(store.APP_DIR, "manifest"),
    ]
    for manifest in candidates:
        try:
            with open(manifest, "r", encoding="utf-8", errors="replace") as handle:
                for line in handle:
                    if line.startswith("version"):
                        value = line.partition("=")[2].strip().strip('"')
                        if value:
                            return value
        except OSError:
            continue
    return "unknown"


def _record(result: dict) -> None:
    settings = load_settings()
    settings["lastAttemptAt"] = int(time.time())
    settings["lastStatus"] = {
        "ok": bool(result.get("ok")),
        "message": result.get("message") or "",
        "name": result.get("name") or "",
        "time": int(time.time()),
    }
    if result.get("ok"):
        settings["lastSuccessAt"] = int(time.time())
    store.atomic_write_json(SETTINGS_FILE, settings)


def record_failure(message: str) -> None:
    _record({"ok": False, "message": message})


def list_backups(settings: dict | None = None) -> list[dict]:
    directory = resolve_directory(settings)
    items = []
    for path in glob.glob(os.path.join(directory, f"{ARCHIVE_PREFIX}-*.tar.gz")):
        try:
            stat = os.stat(path)
        except OSError:
            continue
        items.append({
            "name": os.path.basename(path),
            "size": stat.st_size,
            "mtime": int(stat.st_mtime),
        })
    # 同一秒内生成的多个归档 mtime 相同，只按 mtime 排会让顺序取决于目录遍历顺序，
    # 于是 prune() 有可能把「刚生成的那一个」当成最旧的删掉。名字里带时间戳，
    # 拿它当第二排序键，同一秒内的先后也稳定。
    items.sort(key=lambda item: (item["mtime"], item["name"]), reverse=True)
    return items


def find_backup(name: str) -> str | None:
    """安全地按文件名定位备份，拒绝任何路径穿越。"""
    safe = (name or "").strip()
    # 只接受纯文件名：带分隔符或 .. 的输入一律拒绝，不做静默修正
    if not safe or safe != os.path.basename(safe) or safe in (".", ".."):
        return None
    if not safe.startswith(f"{ARCHIVE_PREFIX}-") or not safe.endswith(".tar.gz"):
        return None
    path = os.path.join(resolve_directory(), safe)
    return path if os.path.isfile(path) else None


def delete_backup(name: str) -> bool:
    path = find_backup(name)
    if not path:
        return False
    try:
        os.unlink(path)
        return True
    except OSError:
        return False


# ---------------------------------------------------------------------------
# 恢复
# ---------------------------------------------------------------------------
# 只认下面这几类成员，其余一律忽略。恢复**不**调用 tarfile.extractall()，而是自己
# 读内容、自己决定写到哪里：归档里的路径永远不会成为写盘目标，符号链接 / 设备文件
# 也不会被落成设备上的文件。

MESSAGE_NOT_FOUND = "找不到该备份文件"
MESSAGE_BROKEN = "备份文件不完整或已损坏"
MESSAGE_FOREIGN = "不是本应用的备份文件"

RESTORE_MANIFEST = "manifest.json"
RESTORE_PREFS = "prefs.json"
RESTORE_NOTIFICATIONS = "notifications.json"


class BackupNotFound(ValueError):
    """找不到指定的备份文件。handler 据此回 404，与其它 400 分支区分开。"""


def _safe_member_name(member: tarfile.TarInfo) -> str:
    """取成员归一化后的相对路径；绝对路径或含 .. 段的一律判定为损坏。

    这里刻意不做「跳过可疑成员」：带着越界路径的归档本身就可疑，静默跳过等于
    把它当成正常归档继续处理，出问题的人也就看不到任何线索。
    """
    text = (member.name or "").replace("\\", "/")
    # tar 里常见 "./x" 前缀，去掉再判，避免把正常打包的归档误判成损坏
    while text.startswith("./"):
        text = text[2:]
    if not text:
        # "." / "./" 是归档根目录条目，本身没有可写目标，不算越界
        return ""
    if text.startswith("/"):
        raise ValueError(MESSAGE_BROKEN)
    parts = [part for part in text.split("/") if part not in ("", ".")]
    if any(part == ".." for part in parts):
        raise ValueError(MESSAGE_BROKEN)
    # Windows 盘符形式的绝对路径，换到 Windows 上运行时同样越界
    if parts and len(parts[0]) == 2 and parts[0][1] == ":" and parts[0][0].isalpha():
        raise ValueError(MESSAGE_BROKEN)
    return "/".join(parts)


def _classify_member(name: str) -> tuple[str, str]:
    """把成员归入可恢复的几类，返回 (类型, 附加名)；不恢复的返回 ("", "")。

    jail.d 与 filter.d 都只接受「一层」成员：jail.d/<文件>、
    filter.d/<名字>.local。过滤器名还要过 NAME_RE，写出去的文件名不可能带路径。
    """
    if name in (RESTORE_MANIFEST, RESTORE_PREFS, RESTORE_NOTIFICATIONS):
        return "config", name
    parts = name.split("/")
    if len(parts) == 2 and parts[0] == "jail.d" and parts[1]:
        return "jail", parts[1]
    if len(parts) == 2 and parts[0] == "filter.d" and parts[1].endswith(".local"):
        filter_name = parts[1][:-len(".local")]
        if jailconf.NAME_RE.match(filter_name):
            return "filter", filter_name
    return "", ""


def _parse_json_text(text: str):
    """解析归档里的 JSON；解析不了就是归档损坏，不要当成「内容为空」。"""
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(MESSAGE_BROKEN) from exc


def _parse_manifest(text: str) -> dict:
    """校验归档来路：必须是本应用写出的备份。"""
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(MESSAGE_FOREIGN) from exc
    if not isinstance(data, dict) or data.get("app") != APP_FOLDER_NAME:
        raise ValueError(MESSAGE_FOREIGN)
    return data


def restore_backup(name: str) -> dict:
    """把一份归档写回当前配置，返回恢复结果。

    读取与校验全部在内存里做完，只有整份归档都通过（路径、manifest、JSON 结构）才
    开始写盘 —— 「不是本应用的备份」不应该先改掉一半配置再说不行。
    重载 fail2ban 放在最后，结果只记录不抛出：配置已经写下去了，这时报错会让用户
    以为恢复没生效。
    """
    path = find_backup(name)
    if not path:
        raise BackupNotFound(MESSAGE_NOT_FOUND)

    manifest = None
    jail_text = None
    jail_is_managed = False
    prefs_data = None
    notifications_data = None
    filters: list[tuple[str, str]] = []

    try:
        with tarfile.open(path, "r:*") as archive:
            for member in archive.getmembers():
                # 路径校验对全部成员生效（越界就是可疑归档），只有普通文件才会被读
                normalized = _safe_member_name(member)
                # 目录、符号链接、设备文件都不是本应用写出的内容，直接忽略
                if not normalized or not member.isfile():
                    continue
                kind, extra = _classify_member(normalized)
                if not kind:
                    continue
                handle = archive.extractfile(member)
                if handle is None:
                    raise ValueError(MESSAGE_BROKEN)
                text = handle.read().decode("utf-8", errors="replace")
                if kind == "config" and extra == RESTORE_MANIFEST:
                    manifest = _parse_manifest(text)
                elif kind == "jail":
                    # 正常归档里只有一份托管配置。万一有多份，优先取文件名与当前
                    # 托管文件同名的那一份，其余按出现顺序覆盖，不留下"看运气"的结果。
                    managed = extra == os.path.basename(jailconf.MANAGED_FILE)
                    if jail_text is None or managed or not jail_is_managed:
                        jail_text = text
                        jail_is_managed = managed
                elif kind == "filter":
                    filters.append((extra, text))
                elif kind == "config" and extra == RESTORE_PREFS:
                    prefs_data = _parse_json_text(text)
                elif kind == "config" and extra == RESTORE_NOTIFICATIONS:
                    data = _parse_json_text(text)
                    # 结构不对就跳过：宁可少恢复一块，也不要把半份通知配置写进去
                    if isinstance(data, dict) and isinstance(data.get("channels"), list):
                        notifications_data = data
    except (tarfile.TarError, EOFError, OSError) as exc:
        # 截断、非 tar/gz、崩掉的 gzip 头、读到一半的 I/O 错误都算归档不可用。
        # 这一段只读不写，所以这里的 OSError 与「写盘失败」不是一回事。
        raise ValueError(MESSAGE_BROKEN) from exc

    if manifest is None:
        raise ValueError(MESSAGE_FOREIGN)

    restored = {"jail": False, "filters": 0, "prefs": False, "notifications": False}

    if jail_text is not None or filters:
        # 只在真要写 fail2ban 配置时才建目录：系统没装 fail2ban 而只恢复界面偏好时，
        # 不该凭空在 /etc/fail2ban 下造出目录。
        jailconf.ensure_dirs()

    if jail_text is not None:
        # 覆盖托管配置前先留底：恢复错了还能从「维护 → 备份文件」里找回上一份。
        jailconf.backup_file(jailconf.MANAGED_FILE)
        store.atomic_write(jailconf.MANAGED_FILE, jail_text, 0o644)
        restored["jail"] = True

    for filter_name, text in filters:
        _, local_path = jailconf.filter_paths(filter_name)
        store.atomic_write(local_path, text, 0o644)
        # 记进自定义过滤器清单，面板的过滤器列表才会把它当成本应用管理的那一份
        store.record_custom_filter(filter_name, True)
        restored["filters"] += 1

    if isinstance(prefs_data, dict):
        store.save_prefs(prefs_data)
        restored["prefs"] = True

    if notifications_data is not None:
        store.atomic_write_json(notify.SETTINGS_FILE, notifications_data)
        restored["notifications"] = True

    reload_state = {"ok": False, "error": None}
    try:
        f2b.reload()
    except Exception as exc:  # noqa: BLE001 - 重载失败只记录，不能让恢复本身失败
        reload_state = {"ok": False, "error": str(exc)}
    else:
        reload_state = {"ok": True, "error": None}

    return {
        "ok": True,
        "name": os.path.basename(path),
        "restored": restored,
        "reload": reload_state,
    }


def prune(settings: dict | None = None) -> int:
    settings = settings or load_settings()
    try:
        keep = max(1, min(int(settings.get("keep") or DEFAULT_KEEP), 200))
    except (TypeError, ValueError):
        keep = DEFAULT_KEEP
    removed = 0
    for item in list_backups(settings)[keep:]:
        path = find_backup(item["name"])
        if not path:
            continue
        try:
            os.unlink(path)
            removed += 1
        except OSError:
            pass
    return removed


# ---------------------------------------------------------------------------
# 调度
# ---------------------------------------------------------------------------

class Scheduler(threading.Thread):
    """按设定间隔触发自动备份；关闭时只休眠，不做任何事。"""

    daemon = True

    def __init__(self):
        super().__init__(name="f2b-backup-scheduler")
        self._stop = threading.Event()

    def stop(self) -> None:
        self._stop.set()

    def run(self) -> None:
        # 启动后先等一轮，避免服务重启时立刻产生备份
        if self._stop.wait(60):
            return
        while not self._stop.is_set():
            try:
                self.tick()
            except Exception:  # noqa: BLE001 - 调度线程不应因异常退出
                pass
            self._stop.wait(CHECK_INTERVAL)

    def tick(self) -> None:
        settings = load_settings()
        if not settings.get("enabled"):
            return
        try:
            interval = max(1, int(settings.get("intervalHours") or 24)) * 3600
        except (TypeError, ValueError):
            interval = 24 * 3600
        last = max(int(settings.get("lastAttemptAt") or 0),
                   int(settings.get("lastSuccessAt") or 0))
        if time.time() - last < interval:
            return
        try:
            create_backup("auto")
        except (OSError, ValueError) as exc:
            record_failure(f"自动备份失败：{exc}")

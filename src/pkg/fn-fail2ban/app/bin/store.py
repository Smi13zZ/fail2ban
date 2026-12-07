"""应用运行时存储：界面偏好、会话签名与设备级 API Token。

登录页已经删掉（打开面板即进管理界面），所以这里只剩两件事：
读凭据文件里的 sessionSecret / apiToken，以及界面偏好。
密码哈希那条路径随登录页一起撤掉了 —— 留着它只会让人以为面板还有口令。

仅使用 Python 标准库，保证在 fnOS 上零依赖运行。
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import os
import secrets
import shutil
import stat
import tempfile
import time

PBKDF2_ITERATIONS = 200_000
SESSION_TTL = 7 * 24 * 3600  # 7 天


def _env(name: str, default: str) -> str:
    value = os.environ.get(name)
    return value if value else default


ETC_DIR = _env("TRIM_PKGETC", "/var/apps/fn-fail2ban/etc")
VAR_DIR = _env("TRIM_PKGVAR", "/var/apps/fn-fail2ban/var")
APP_DIR = _env("TRIM_APPDEST", "/var/apps/fn-fail2ban/target")
WEB_DIR = os.path.join(APP_DIR, "web")

CREDENTIALS_FILE = os.path.join(ETC_DIR, "credentials.json")
PREFS_FILE = os.path.join(VAR_DIR, "prefs.json")
#: 配置快照目录。另外三个产品线都叫 ``backups``（复数），这里 26.12.30 起对齐。
BACKUP_DIR = os.path.join(VAR_DIR, "backups")
#: 旧名字。升级上来时里面可能还有历史快照，见 migrate_backup_dir()。
LEGACY_BACKUP_DIR = os.path.join(VAR_DIR, "backup")
CUSTOM_FILTER_LIST = os.path.join(VAR_DIR, "custom-filters.list")

# 界面偏好：theme / lang / sidebar / density 是「看」的，logLines / autoReload /
# confirmDanger 是「用」的。全部有默认值，旧版 prefs.json 缺键时自然回落。
DEFAULT_PREFS: dict = {
    "theme": "auto",
    # "" = 跟随浏览器语言；面板只提供中文与英文两套界面
    "lang": "",
    # auto = 记住上次的展开状态；expanded / collapsed = 每次打开都按这个来
    "sidebar": "auto",
    # comfortable = 默认行高；compact = 压缩表格行高，一屏多看几行
    "density": "comfortable",
    "logLines": 400,
    "autoReload": True,
    "confirmDanger": True,
    # 更新专用代理：只作用于「查新版本」与「下载更新包」，空串 = 直连。
    # 放在 prefs 里而不是 jail 设置里：它属于面板自身的行为。
    "updateProxy": "",
    # GitHub API token（可选）：匿名额度按出口 IP 每小时 60 次，共享出口常常
    # 抢不到；带上 token 是 5000 次/小时、按 token 计。空串 = 匿名。
    "updateToken": "",
}

# 每个偏好的合法取值：load / save 都过一遍，坏值回落默认，
# 免得前端写进一个拼错的值后整个界面停在奇怪状态。
PREFS_CHOICES: dict = {
    "theme": ("auto", "dark", "light"),
    "lang": ("", "zh", "en"),
    "sidebar": ("auto", "expanded", "collapsed"),
    "density": ("comfortable", "compact"),
}


def _clean_pref(key: str, value):
    """把一个偏好值收敛到合法范围；不合法返回默认值。"""
    default = DEFAULT_PREFS.get(key)
    choices = PREFS_CHOICES.get(key)
    if choices is not None:
        text = value if isinstance(value, str) else ""
        return text if text in choices else default
    if key == "logLines":
        try:
            number = int(value)
        except (TypeError, ValueError):
            return default
        return max(20, min(5000, number))
    if key in ("autoReload", "confirmDanger"):
        return bool(value)
    if key == "updateProxy":
        # 代理地址是自由字符串，但必须是字符串且别长到把配置撑坏。
        return str(value or "").strip()[:2048]
    if key == "updateToken":
        # token 同样是自由字符串。去掉首尾空白：从剪贴板粘过来常带换行，
        # 而请求头里带换行会直接报错。
        return str(value or "").strip()[:512]
    return value if value is not None else default


def migrate_backup_dir() -> None:
    """把旧目录 ``backup/`` 里的历史快照搬进 ``backups/``，并收紧已有文件的权限。

    搬只在**新目录还不存在**时做，这样重复调用不会把用户后来删掉的文件再变出来。
    但**权限修正每次启动都做**：26.12.29 那一版把快照搬过来时还没收紧 mode，
    现场因此留下一批 700 的 .bak；只在「搬迁那一次」chmod 的话，这些文件永远
    不会被动到。.bak 里装的是 jail 与 prefs 的内容，不该带执行位。
    """
    if os.path.isdir(LEGACY_BACKUP_DIR) and not os.path.exists(BACKUP_DIR):
        _move_legacy_snapshots()
    _tighten_snapshot_modes()


def _move_legacy_snapshots() -> None:
    """搬一次：新建 backups/，把 backup/ 里能搬的都挪过来，然后删掉旧目录。"""
    try:
        os.makedirs(BACKUP_DIR, exist_ok=True)
    except OSError:
        return
    moved_all = True
    try:
        entries = os.listdir(LEGACY_BACKUP_DIR)
    except OSError:
        return
    for name in entries:
        source = os.path.join(LEGACY_BACKUP_DIR, name)
        target = os.path.join(BACKUP_DIR, name)
        if os.path.exists(target):
            continue
        try:
            os.replace(source, target)
        except OSError:
            # 跨设备时 os.replace 会失败，退回复制 + 删除
            try:
                shutil.copy2(source, target)
                os.unlink(source)
            except OSError:
                moved_all = False
    if not moved_all:
        # 还有搬不动的东西：旧目录留着，下次启动再试。
        return
    try:
        os.rmdir(LEGACY_BACKUP_DIR)
    except OSError:
        pass


def _tighten_snapshot_modes() -> None:
    """把 backups/ 里的 *.bak 统一成 600。

    每次启动都跑，而不是只在迁移时跑：一次搬过来的文件可能来自任何历史版本，
    其中就有把 .bak 写成 700 的那些。只处理 .bak —— 同目录下的 *.tar.gz 归
    backup.py 管，那边有自己的 chmod。
    """
    try:
        entries = os.listdir(BACKUP_DIR)
    except OSError:
        return
    for name in entries:
        if not name.endswith(".bak"):
            continue
        path = os.path.join(BACKUP_DIR, name)
        try:
            if stat.S_IMODE(os.stat(path).st_mode) == 0o600:
                continue
        except OSError:
            continue
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def ensure_dirs() -> None:
    # 迁移必须在建新目录之前跑：一旦 makedirs 把 backups/ 建出来，
    # migrate_backup_dir() 就会认为「已经搬过了」而直接返回。
    migrate_backup_dir()
    for path in (ETC_DIR, VAR_DIR, BACKUP_DIR):
        os.makedirs(path, exist_ok=True)
    # 目录权限不能交给 umask：迁移时新建的 backups/ 会按 022 变成 755，
    # 而旧目录是 700。仓库里存的是 jail 配置与 prefs（含 updateToken 字段），
    # 历史上它就是 700，别因为一次改名把它放宽。
    for path in (VAR_DIR, BACKUP_DIR):
        try:
            os.chmod(path, 0o700)
        except OSError:
            pass


# ---------------------------------------------------------------------------
# 通用读写
# ---------------------------------------------------------------------------

def read_json(path: str, default=None):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return default


def atomic_write(path: str, text: str, mode: int = 0o600) -> None:
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".tmp-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def atomic_write_json(path: str, data, mode: int = 0o600) -> None:
    atomic_write(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n", mode)


# ---------------------------------------------------------------------------
# 凭证
# ---------------------------------------------------------------------------

def _hash_password(password: str, salt: bytes, iterations: int = PBKDF2_ITERATIONS) -> bytes:
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)


def load_credentials() -> dict | None:
    data = read_json(CREDENTIALS_FILE)
    if not isinstance(data, dict) or "password" not in data:
        return None
    return data


def save_credentials(username: str, password: str) -> dict:
    ensure_dirs()
    salt = secrets.token_bytes(16)
    iterations = PBKDF2_ITERATIONS
    digest = _hash_password(password, salt, iterations)
    data = {
        "username": username,
        "password": {
            "algo": "pbkdf2_sha256",
            "iterations": iterations,
            "salt": base64.b64encode(salt).decode("ascii"),
            "hash": base64.b64encode(digest).decode("ascii"),
        },
        "sessionSecret": secrets.token_hex(32),
        "apiToken": secrets.token_urlsafe(32),
        "createdAt": int(time.time()),
        "updatedAt": int(time.time()),
    }
    existing = load_credentials()
    if existing and isinstance(existing.get("sessionSecret"), str):
        # 保留既有会话密钥，避免改密码时强制重新登录
        data["sessionSecret"] = existing["sessionSecret"]
    atomic_write_json(CREDENTIALS_FILE, data)
    return data


def session_secret() -> str | None:
    data = load_credentials()
    if not data:
        return None
    secret = data.get("sessionSecret")
    return secret if isinstance(secret, str) and secret else None


def api_token() -> str | None:
    data = load_credentials()
    if not data:
        return None
    token = data.get("apiToken")
    return token if isinstance(token, str) and token else None


# ---------------------------------------------------------------------------
# 会话（无状态签名令牌）
# ---------------------------------------------------------------------------

def _b64d(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


def verify_session(token: str | None) -> str | None:
    if not token or "." not in token:
        return None
    secret = session_secret()
    if not secret:
        return None
    body, _, signature = token.partition(".")
    expected = hmac.new(secret.encode("utf-8"), body.encode("ascii"), hashlib.sha256).digest()
    try:
        provided = _b64d(signature)
    except (ValueError, binascii.Error):
        return None
    if not hmac.compare_digest(expected, provided):
        return None
    try:
        payload = json.loads(_b64d(body).decode("utf-8"))
    except (ValueError, UnicodeDecodeError, binascii.Error):
        return None
    if not isinstance(payload, dict) or payload.get("exp", 0) < time.time():
        return None
    username = payload.get("u")
    return username if isinstance(username, str) and username else None


# ---------------------------------------------------------------------------
# 界面偏好
# ---------------------------------------------------------------------------

def load_prefs() -> dict:
    prefs = dict(DEFAULT_PREFS)
    stored = read_json(PREFS_FILE)
    if isinstance(stored, dict):
        for key, value in stored.items():
            if key in DEFAULT_PREFS:
                prefs[key] = _clean_pref(key, value)
    return prefs


def save_prefs(updates: dict) -> dict:
    prefs = load_prefs()
    for key, value in (updates or {}).items():
        if key in DEFAULT_PREFS:
            prefs[key] = _clean_pref(key, value)
    ensure_dirs()
    atomic_write_json(PREFS_FILE, prefs)
    return prefs


def record_custom_filter(name: str, present: bool = True) -> None:
    names = set(read_custom_filters())
    if present:
        names.add(name)
    else:
        names.discard(name)
    ensure_dirs()
    atomic_write(CUSTOM_FILTER_LIST, "\n".join(sorted(names)) + ("\n" if names else ""))


def read_custom_filters() -> list[str]:
    try:
        with open(CUSTOM_FILTER_LIST, "r", encoding="utf-8") as handle:
            return [line.strip() for line in handle if line.strip()]
    except OSError:
        return []

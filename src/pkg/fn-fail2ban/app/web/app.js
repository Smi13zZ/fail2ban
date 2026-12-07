/* ---------------------------------------------------------------------------
   Fail2ban · fnOS 原生客户端 · 前端逻辑（无构建、无依赖）
   --------------------------------------------------------------------------- */
(function () {
  'use strict';

  /* ------------------------------------------------------- i18n 桥接 */

  // i18n.js 先于本文件加载，提供 I18N.t。这里做一层薄包装：
  // 1) 缺少 I18N 时不留白（返回 key 名的兜底由 I18N 自己负责）；
  // 2) 统一从 I18N 取，绝不在本文件缓存语言值，切语言后才即时生效。
  var I18N_ = window.I18N || null;

  function t(key, params) {
    return I18N_ ? I18N_.t(key, params) : key;
  }

  function currentLang() {
    return I18N_ ? I18N_.currentLang() : 'zh';
  }

  // 后端返回的 message / error 是中文。中文界面用「动作 + 原因」；
  // 英文界面不能把中文漏出去，只用本地模板。
  //
  // 以前中文界面直接 return err.message，于是 41 处调用点补的 fallbackKey
  // 在中文下全被原话顶掉，用户看到的还是「重启失败: ...」这种没有对象的句子。
  // 现在：给了 fallbackKey 就把原话填进 {detail}，前缀（保存失败 / 删除失败…）
  // 一定会出现；没给就退回通用的 err.generic，行为跟以前一致。
  function localizeErr(err, fallbackKey, params) {
    var detail = (err && err.message) || '';
    var p = params || {};
    /* 注意：i18n 的 t() 对缺失的占位符会原样保留 `{detail}`，
       所以这里必须显式给一个值（哪怕是空串），不能靠省略。 */
    if (p.detail === undefined) p.detail = detail;
    var fallback = t(fallbackKey || 'err.generic', p);
    if (currentLang() !== 'en') {
      /* 没给 fallbackKey：保持老行为（原话优先），避免影响未改造的调用点 */
      if (!fallbackKey) return detail || fallback;
      /* 给了 fallbackKey：模板里已经含 {detail}，直接用它，前缀不会丢 */
      return fallback;
    }
    /* 英文界面：有 HTTP 状态码时带上码，但原因仍要写清，不能只剩「Operation failed」 */
    if (err && err.status) {
      return detail
        ? t('err.httpStatusWithDetail', { code: err.status, detail: detail })
        : t('err.httpStatus', { code: err.status });
    }
    return fallback;
  }

  // 成功类消息同理：中文界面用后端原话（更具体），英文界面用本地模板。
  function localizeMsg(message, fallbackKey, params) {
    var fallback = t(fallbackKey, params);
    if (currentLang() !== 'en' && message) return message;
    return fallback;
  }

  // 备份记录里的 message 是后端拼的中文（「已备份到 /vol1/...」）。
  // 中文界面原样用（路径更具体），英文界面按 resultKind 本地重渲染。
  function localizeStatusMessage(status) {
    if (!status) return '';
    if (currentLang() !== 'en') return status.message || '';
    if (status.resultKind === 'backedUp') {
      return t('set.backupTo', { path: status.directory || '' });
    }
    return '';
  }

  // 后端下发的 UI 文案（字段 label/help、渠道名、模板说明…）是中文，
  // 前端按源文反查字典再翻译；查不到就回退原文，绝不显示空串。
  function tSrc(text) {
    if (text === null || text === undefined) return '';
    text = String(text);
    if (currentLang() === 'zh') return text;
    if (!I18N_ || !I18N_.tSrc) return text;
    var translated = I18N_.tSrc(text);
    return (translated === null || translated === undefined) ? text : translated;
  }

  /* ---------------------------------------------------------------- 基础 */

  var API_BASE = (function () {
    var path = location.pathname;
    if (!path.endsWith('/')) {
      var file = path.split('/').pop() || '';
      if (!file.includes('.')) {
        location.replace(path + '/' + location.search + location.hash);
        return path + '/';
      }
      path = path.slice(0, path.length - file.length);
    }
    return path;
  })();

  var state = {
    session: null,
    meta: null,
    prefs: null,
    view: 'dashboard',
    overview: null,
    jails: [],
    settings: null,
    // 全局白名单（ignoreip）的条目草稿；null = 尚未从 settings 拆分
    ignoreIpDraft: null,
    // 正在行内编辑的那一条的索引；null = 没有在编辑
    ignoreIpEdit: null,
    filters: [],
    filterSel: null,
    filterData: null,
    // 过滤器列表的分类与关键字（status: enabled | disabled | all）
    filterOpts: { status: 'enabled', search: '' },
    // bans.sort 只作用于 IP 列；selected 是汇总视图的勾选集（ip -> [jail…]）
    bans: { jail: '', status: null, all: null, search: '', sort: { key: 'ip', dir: 'asc' }, selected: {} },
    // 概览页「防护中的 Jail」表排序：name | count | total | failed
    dashSort: { key: 'name', dir: 'asc' },
    logs: null,
    // level 是日志页的分段筛选（all | ban | unban | found | warn | error），纯前端过滤
    logOpts: { lines: 400, keyword: '', auto: false, level: 'all' },
    jailOpts: { scope: 'enabled', search: '', sort: { key: 'name', dir: 'asc' } },
    fnknock: null,
    fnkBlacklist: null,
    fnkOpts: { page: 1, limit: 20, search: '' },
    // 与敲门的联动拆成六块，一次只看一块（mode | sync | conn | status | list | log）
    fnkTab: 'mode',
    // 通知分区：接口原样返回；testing 是正在发测试消息的渠道 id（空串表示没有）
    notifications: null,
    // 投递记录：status 是筛选条件（all | ok | fail），data 是接口返回的
    // {items, total, kept, max}
    deliv: { status: 'all', data: null, resetScroll: false },
    // 存储页：report 是 /api/storage 的原样返回
    storage: null,
    // 设置页当前分区（panel | appearance | policy | notify | backup | storage | update | about）
    setTab: 'panel',
    // 更新页：info 是 /api/update 的返回；版本检查有独立节流，不跟着刷新按钮走
    update: {
      info: null,
      checking: false,
      // 升级过程：poll 定时器、已展示过的最大百分比（只增不减）、安装前版本
      poll: null,
      maxPct: 0,
    // 阶段单调性基线（同一 attempt 内有效）
    monoAttempt: -1,
    monoPhase: '',
      before: '',
      phase: '',
      done: false,
      // 服务端每次尝试递增的编号，以及「本轮之前那个编号」的基线。
      // 服务端的失败状态是终态、不会自己回 idle，所以重试后的第一次轮询读到
      // 的往往还是上一轮的死信；编号没超过基线就不属于本轮，接着轮询。
      attempt: 0,
      ignoreAttempt: 0,
      // 安装脚本有没有回滚包可退。false 时不能说「失败会自动回滚」。
      rollback: null,
      // 上一次一键升级的失败原因。遮罩一关就只剩 toast，用户回头想看
      // 「刚才到底为什么失败」就没处看了；留在设置页顶部更经得起回看。
      error: '',
      // 安装脚本日志的尾部：服务端每次轮询都带着，但只在失败时展示 ——
      // 升级途中这堆输出用户看不懂也帮不上忙，失败时它是唯一能说清卡在哪
      // 一步的证据。内容已在服务端滤掉 appcenter-cli 的转圈帧。
      installLog: '',
      // 与上面同一句话，但渲染在内容区顶部的独立失败条上 —— 用户可能已经
      // 离开设置页，那条是唯一还看得见的地方。
      failText: '',
      lastCheckAt: 0,
      lastFailAt: 0
    },
    loading: false
  };

  // 视图 id 是路由键，不能翻译；标题用 getter 让切语言即时生效
  var VIEW_TITLES = {
    get dashboard() { return t('nav.dashboard'); },
    get jails() { return t('nav.jails'); },
    get bans() { return t('nav.bans'); },
    get filters() { return t('nav.filters'); },
    get fnknock() { return t('nav.fnknock'); },
    get settings() { return t('nav.settings'); },
    get logs() { return t('nav.logs'); }
  };

  // 设置页的分区。id 是路由键，文案在 set.tab.<id> 下。
  // 「说明」放最后第二位：它列的是文件位置与端口，属于查阅性质的参考页，
  // 不适合夹在会改配置的分区中间。
  var SET_TABS = ['panel', 'appearance', 'policy', 'notify', 'maint', 'storage',
    'update', 'guide', 'about'];
  var SET_TAB_KEY = 'set.tab.';

  function setTabLabel(id) {
    return t(SET_TAB_KEY + id);
  }

  // fn-knock 联动页的分区：与设置页同一套标签条，一次只展开一块。
  var FNK_TABS = ['mode', 'sync', 'conn', 'status', 'list', 'log'];

  // 前缀单独放变量里，与 set.tab. 同一写法：i18n 闸门按字面量核对引用，
  // 直接写 'fnk.tab.' + id 会被当成「引用了不存在的 key fnk.tab.」。
  var FNK_TAB_KEY = 'fnk.tab.';

  function fnkTabLabel(id) {
    return t(FNK_TAB_KEY + id);
  }

  // 旧地址 → 新地址。老书签和浏览器历史里还留着一整页的 hash，
  // 直接当未知视图处理会掉回概览，用户以为功能没了。
  var LEGACY_VIEW_HASH = {
    notifications: 'notify',
    storage: 'storage',
    update: 'update'
  };

  // 主题名随语言变化：用 getter 每次实时取，不在模块加载时固化
  var THEME_LABELS = {
    get auto() { return t('common.themeAuto'); },
    get dark() { return t('common.themeDark'); },
    get light() { return t('common.themeLight'); }
  };
  // 侧栏底部的图标与面板内其它图标同一套笔触：18px、1.8 线宽、圆角端点。
  // 主题三态用「显示器 / 月亮 / 太阳」——显示器表示跟随系统，和「跟随系统」这层
  // 语义对得上；用半明半暗的圆在 18px 下会糊成一团看不出是圆。
  var SVG_OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">';

  var THEME_ICONS = {
    light: SVG_OPEN + '<circle cx="12" cy="12" r="4"/>' +
      '<path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2' +
      'M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    dark: SVG_OPEN + '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z"/></svg>',
    auto: SVG_OPEN + '<rect x="2" y="3" width="20" height="14" rx="2"/>' +
      '<path d="M8 21h8M12 17v4"/></svg>'
  };

  // 语言按钮：文/A 字符图标，表示「界面语言」
  var LANG_ICON = SVG_OPEN + '<path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/>' +
    '<path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/>' +
    '<path d="M14 18h6"/></svg>';

  // 版本行前的地球图标：面板版本是「本机运行的这一套」，
  // 后面跟引擎版本，与概览里显示的同源
  var GLOBE_ICON = SVG_OPEN + '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/>' +
    '<path d="M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18z"/></svg>';

  // 铃铛：通知空态与渠道行的图标（内联 SVG，不额外引资源）
  var BELL_ICON = SVG_OPEN + '<path d="M6 8a6 6 0 1 1 12 0c0 5 2 6 2 6H4s2-1 2-6"/>' +
    '<path d="M10.3 20a2 2 0 0 0 3.4 0"/></svg>';

  // 折叠按钮：方框 + 左侧竖线 + 方向箭头（收起时箭头朝左，展开时朝右）
  // 「检查更新」按钮的刷新图标：与遮罩上的旋转图标同一套线条，
  // 检查进行中时靠 .btn .ic.spinning 转起来。
  var REFRESH_ICON = SVG_OPEN + '<path d="M20 11A8 8 0 0 0 6.3 6.3L4 8.5"/>' +
    '<path d="M4 4v4.5h4.5"/><path d="M4 13a8 8 0 0 0 13.7 4.7L20 15.5"/>' +
    '<path d="M20 20v-4.5h-4.5"/></svg>';

  // 「一键更新」的火箭图标：与刷新图标同一套线条（24 的 viewBox、描边 1.8），
  // 两个按钮并排时线条粗细看起来一致。
  var DOWNLOAD_ICON = SVG_OPEN + '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/>' +
    '<path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 6.5-6 9a22.35 22.35 0 0 1-3.95 2z"/>' +
    '<path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/>' +
    '<path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/></svg>';

  var COLLAPSE_ICONS = {
    collapsed: SVG_OPEN + '<rect x="3" y="3" width="18" height="18" rx="2"/>' +
      '<path d="M9 3v18"/><path d="m14 9 3 3-3 3"/></svg>',
    expanded: SVG_OPEN + '<rect x="3" y="3" width="18" height="18" rx="2"/>' +
      '<path d="M9 3v18"/><path d="m16 15-3-3 3-3"/></svg>'
  };

  var $ = function (sel, root) { return (root || document).querySelector(sel); };

  function esc(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* Release 正文的 Markdown → HTML。md.js 没加载上就退回「转义 + 保留换行」，
     排版可以丢，绝不能把外网正文当 HTML 直接插进去。 */
  function renderNotes(raw) {
    if (window.MD) return window.MD.render(raw);
    return esc(raw).replace(/\r?\n/g, '<br>');
  }

  function api(path, options) {
    var opts = options || {};
    var init = {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: { 'Accept': 'application/json' }
    };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    /* 超时：默认不设（普通接口由浏览器自己决定），但升级收尾的探测必须设。
       面板停服那段时间，TCP 连接可能既不返回也不立刻 RST，fetch 会一直挂着；
       reloadWhenBack 靠 .catch 推进退避重试，挂住就等于永远不重试 ——
       遮罩停在「已更新到 vX，正在刷新…」不再动，看着就是卡死。 */
    var timeoutMs = Number(opts.timeout) || 0;
    if (timeoutMs > 0 && typeof AbortController === 'function') {
      var ctrl = new AbortController();
      init.signal = ctrl.signal;
      setTimeout(function () { try { ctrl.abort(); } catch (e) { /* ignore */ } }, timeoutMs);
    }
    return fetch(API_BASE + 'api/' + path, init).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!res.ok) {
          // code 一并挂到错误对象上：界面按它翻译，error 里的中文只给中文界面看。
          // 挂 payload 是为了让调用方能读到 latest / rollback 这些附加字段。
          var err = new Error((data && data.error) || t('err.http', { code: res.status }));
          err.status = res.status;
          err.code = (data && data.code) || '';
          err.payload = data || {};
          throw err;
        }
        /* 200 但响应体不是 JSON —— 网关在服务重启那几秒会直接甩一个空壳
           （实测 9 字节），状态码却是 200。原样返回 null 会让调用方把它当成
           「接口通了、只是没数据」，于是把版本号判成「还没变」，升级遮罩
           一直挂着。这里按失败处理，让上层走自己的重试分支。 */
        if (data === null) {
          var bad = new Error(t('err.http', { code: res.status }));
          bad.status = res.status;
          bad.code = 'badBody';
          bad.payload = {};
          throw bad;
        }
        return data;
      });
    });
  }

  /* 停留时长按「读得完」算，不按「成功/失败」算。
     200ms/字 = 300 字/分的保守阅读速度；base 保证短句也有基本可读时间；
     封顶 9 秒 —— 再长就不该靠一闪而过的提示，要留在页面上。

     原先这里是 `ms || (kind === 'err' ? 6000 : 3200)`，另有 29 处调用点各自
     手写毫秒值（散成 9 种：1600/2400/4000/4200/5000/6000/7000/8000/9000），
     同一个「更新完成」一处给 4 秒、一处给 6 秒。现在统一走这个函数，
     调用点只在确实需要时传一个档位名（见 dwellMs 的 tier），不再写字面数字。 */
  function dwellMs(message, kind, tier) {
    var n = String(message || '').length;
    var base = kind === 'err' ? 3200 : 2600;
    var ms = Math.min(9000, Math.max(base, n * 200));
    /* flash：用户不需要读的确认（切主题、切语言），压到最短 */
    if (tier === 'flash') return Math.min(ms, 1600);
    /* quiet：不需要行动的一句（「已在白名单里」「已是最新」），不超过 3 秒 */
    if (tier === 'quiet') return Math.min(ms, 3000);
    /* long：需要用户据此处理（失败、恢复后重载失败），至少 8 秒 */
    if (tier === 'long') return Math.max(ms, 8000);
    return ms;
  }

  function toast(message, kind, tier) {
    var host = $('#toastHost');
    var node = document.createElement('div');
    node.className = 'toast ' + (kind || '');
    node.textContent = message;
    host.appendChild(node);
    setTimeout(function () {
      node.style.opacity = '0';
      node.style.transform = 'translateX(18px)';
      node.style.transition = 'all .18s';
      setTimeout(function () { node.remove(); }, 200);
    }, dwellMs(message, kind, tier));
  }

  function busy(button, on) {
    if (!button) return;
    if (on) {
      button.dataset.label = button.innerHTML;
      button.innerHTML = ("<span class=\"spinner\"></span> " + t('common.processing'));
      button.disabled = true;
    } else {
      if (button.dataset.label) button.innerHTML = button.dataset.label;
      button.disabled = false;
    }
  }

  function fmtTime(seconds) {
    if (!seconds) return '—';
    var d = new Date(seconds * 1000);
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
      p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  /* 到分钟就够的场合（更新页的「上次检查」）：秒在这里只是噪音，
     而且和同一张卡里「发布时间」那种纯日期写法放在一起显得不齐。 */
  function fmtTimeMin(seconds) {
    if (!seconds) return '—';
    var d = new Date(seconds * 1000);
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
      p(d.getHours()) + ':' + p(d.getMinutes());
  }

  // 运行时长：后端给的是 {days, hours, minutes} 数值，按当前语言拼；
  // 老版本后端只给中文字符串，那时直接用它，避免出现空值。
  function fmtUptime(system) {
    if (!system) return '—';
    var parts = system.uptimeParts;
    if (parts && typeof parts.days === 'number') {
      if (parts.days > 0) return t('unit.daysHours', { d: parts.days, h: parts.hours });
      if (parts.hours > 0) return t('unit.hoursMinutes', { h: parts.hours, m: parts.minutes });
      return t('unit.minutes', { n: parts.minutes });
    }
    return system.uptime || '—';
  }

  function isOn(value) {
    return ['true', 'yes', '1', 'on'].indexOf(String(value).toLowerCase()) >= 0;
  }


  // 短时间戳：MM-DD HH:mm。封禁列表里一列放得下，完整时间放 title
  function fmtShortTime(seconds) {
    if (!seconds) return '—';
    var d = new Date(Number(seconds) * 1000);
    if (isNaN(d.getTime())) return '—';
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  // 剩余时长：到期时间缺失（老版本后端 / 日志里查不到）一律显示「—」
  function fmtRemain(expiresAt) {
    if (!expiresAt) return '—';
    var left = Number(expiresAt) - Math.floor(Date.now() / 1000);
    if (isNaN(left)) return '—';
    if (left <= 0) return t('unit.expired');
    var days = Math.floor(left / 86400);
    var hours = Math.floor((left % 86400) / 3600);
    var mins = Math.floor((left % 3600) / 60);
    var secs = left % 60;
    if (days > 0) return t('unit.daysHours', { d: days, h: hours });
    if (hours > 0) return t('unit.hoursMinutes', { h: hours, m: mins });
    if (mins > 0) return t('unit.minutesSeconds', { m: mins, s: secs });
    return t('unit.seconds', { n: secs });
  }

  // 到期时间单元格的强调态：≤5 分钟用 .soon，已过期用 .expired
  function expiryClass(expiresAt) {
    var cls = 'ban-expiry';
    if (!expiresAt) return cls;
    var left = Number(expiresAt) - Math.floor(Date.now() / 1000);
    if (isNaN(left)) return cls;
    if (left <= 0) return cls + ' expired';
    if (left <= 300) return cls + ' soon';
    return cls;
  }

  // 封禁时间 / 到期时间 / 剩余 三列的单元格，字段缺失时优雅降级成「—」
  function banTimeCells(record) {
    var bannedAt = record && record.bannedAt;
    var expiresAt = record && record.expiresAt;
    var cls = expiryClass(expiresAt);
    var bannedTitle = bannedAt ? ' title="' + esc(fmtTime(bannedAt)) + '"' : '';
    var expiresTitle = expiresAt ? ' title="' + esc(fmtTime(expiresAt)) + '"' : '';
    return '<td class="c-time hint mono"' + bannedTitle + '>' + esc(fmtShortTime(bannedAt)) + '</td>' +
      '<td class="c-time"><span class="' + cls + '"' + expiresTitle + '>' + esc(fmtShortTime(expiresAt)) + '</span></td>' +
      '<td class="c-time"><span class="' + cls + '"' + expiresTitle + '>' + esc(fmtRemain(expiresAt)) + '</span></td>';
  }

  // IP 排序键：IPv4 按数值段比，其它（IPv6 / 主机名）排在后面按字符串比
  function ipSortKey(ip) {
    var parts = String(ip || '').split('.');
    if (parts.length === 4) {
      var nums = [];
      for (var i = 0; i < 4; i++) {
        if (!/^\d{1,3}$/.test(parts[i])) return [1, String(ip)];
        nums.push(parseInt(parts[i], 10));
      }
      return [0, nums[0], nums[1], nums[2], nums[3]];
    }
    return [1, String(ip)];
  }

  function cmpValues(a, b) {
    var left = Array.isArray(a) ? a : [a];
    var right = Array.isArray(b) ? b : [b];
    for (var i = 0; i < Math.max(left.length, right.length); i++) {
      var x = left[i];
      var y = right[i];
      if (x === y) continue;
      if (x === undefined) return -1;
      if (y === undefined) return 1;
      if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
      var sx = String(x);
      var sy = String(y);
      if (sx === sy) continue;
      return sx < sy ? -1 : 1;
    }
    return 0;
  }

  /* ------------------------------------------------------ 复制到剪贴板 */

  // navigator.clipboard 只在安全上下文可用（面板走 http 时常常不可用），
  // 失败回退 execCommand('copy') + 临时 textarea。
  function legacyCopy(text) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    var ok = false;
    try {
      area.select();
      area.setSelectionRange(0, area.value.length);
      ok = document.execCommand('copy');
    } catch (e) { ok = false; }
    area.remove();
    return ok;
  }

  function copyLabel(button, text, ok) {
    if (!button) {
      toast(ok ? t('common.copiedToast', { text: text }) : t('common.copyFailedHint'), ok ? 'ok' : 'warn', 2000);
      return;
    }
    if (button.dataset.label === undefined) button.dataset.label = button.innerHTML;
    button.classList.add('done');
    button.textContent = ok ? t('common.copied') : t('common.copyFailed');
    setTimeout(function () {
      button.classList.remove('done');
      if (button.dataset.label !== undefined) button.innerHTML = button.dataset.label;
      delete button.dataset.label;
    }, 1200);
  }

  function copyText(text, button) {
    text = String(text === undefined || text === null ? '' : text);
    if (!text) return;
    var fallback = function () { copyLabel(button, text, legacyCopy(text)); };
    if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () {
        copyLabel(button, text, true);
      }).catch(fallback);
      return;
    }
    fallback();
  }

  /* -------------------------------------------------------------- 主题 */

  function currentTheme() {
    return localStorage.getItem('f2b-theme') || 'auto';
  }

  // 侧栏底部版本行只显示面板自身版本。引擎版本在「设置 · 关于」里，
  // 这里再跟一遍会把 25 个等宽字符挤进 216px 的侧栏，尾部一律截断。
  function setVersionLine(version) {
    var text = $('#verText');
    if (!text || !version) return;
    text.textContent = 'v' + version;
    var node = $('#verLine');
    if (node) node.title = 'Fail2ban v' + version;
  }

  function applyTheme(theme) {
    var root = document.documentElement;
    var resolved = theme;
    if (theme === 'auto') {
      resolved = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light' : 'dark';
    }
    root.dataset.theme = resolved;
    localStorage.setItem('f2b-theme', theme);
    // 侧栏底部是图标按钮，图标随模式变化：显示器 / 月亮 / 太阳
    var icon = $('#themeIcon');
    if (icon) icon.innerHTML = THEME_ICONS[theme] || THEME_ICONS.auto;
    var button = $('#btnTheme');
    if (button) {
      button.title = THEME_LABELS[theme] || THEME_LABELS.auto;
      button.setAttribute('aria-label', button.title);
    }
  }

  // 系统主题变化时，“跟随系统”模式下的界面实时切换
  if (window.matchMedia) {
    var systemThemeQuery = window.matchMedia('(prefers-color-scheme: light)');
    var onSystemThemeChange = function () {
      if (currentTheme() === 'auto') applyTheme('auto');
    };
    if (systemThemeQuery.addEventListener) {
      systemThemeQuery.addEventListener('change', onSystemThemeChange);
    } else if (systemThemeQuery.addListener) {
      systemThemeQuery.addListener(onSystemThemeChange);
    }
  }

  /* ---------------------------------------------------------- 侧栏收起 */

  var COLLAPSE_KEY = 'f2b-collapsed';

  function readCollapsed() {
    try { return localStorage.getItem(COLLAPSE_KEY) === '1'; } catch (e) { return false; }
  }

  // 只负责按钮本身的文案与图标，供 applyCollapsed 与偏好切换共用。
  // 方框里那根竖线是侧栏，箭头指向「点了之后侧栏会往哪边动」
  // （收起时箭头朝左 = 展开，展开时箭头朝左带竖线 = 收起）。
  function applyCollapseButton(collapsed) {
    var btn = $('#btnCollapse');
    if (!btn) return;
    btn.title = collapsed ? t('common.sidebarExpand') : t('common.sidebarCollapse');
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    var icon = $('#collapseIcon');
    if (icon) icon.innerHTML = collapsed ? COLLAPSE_ICONS.collapsed : COLLAPSE_ICONS.expanded;
  }

  function applyCollapsed(collapsed) {
    var app = $('#app');
    if (app) app.classList.toggle('collapsed', !!collapsed);
    applyCollapseButton(!!collapsed);
    // 收起状态下导航只剩图标，补上 title 作为悬停提示（展开时移除，避免重复提示）
    var tabs = $('#tabs');
    if (tabs) {
      Array.prototype.forEach.call(tabs.querySelectorAll('button[data-view]'), function (node) {
        var label = node.querySelector('span');
        if (!node.dataset.label && label) node.dataset.label = label.textContent;
        if (collapsed) node.title = node.dataset.label || '';
        else node.removeAttribute('title');
      });
    }
  }

  function toggleCollapsed() {
    var next = !readCollapsed();
    // 折叠按钮永远只改本机记忆，不改服务端偏好：
    // 偏好里的「默认展开 / 默认收起」是每次打开面板的初值，用户点按钮只是这次想换个看法。
    // 这样也不需要给按钮加「已被固定」之类看不见的状态标记。
    try { localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0'); } catch (e) { /* 隐私模式忽略 */ }
    applyCollapsed(next);
  }

  /* ------------------------------------------------ 外观类偏好的即时生效 */

  // 表格密度：html[data-density] 由样式表驱动（compact 压行高与卡片内边距）
  function applyDensity(density) {
    var next = (density === 'compact') ? 'compact' : 'comfortable';
    document.documentElement.dataset.density = next;
  }

  // 侧栏布局：auto = 用本机记住的上次状态；expanded / collapsed = 每次打开都按这个初值。
  // 无论哪种，点折叠按钮都只改本机记忆，不回写偏好 —— 偏好是初值，按钮是这一次。
  function applySidebarPref(sidebar) {
    var pref = sidebar || 'auto';
    var app = $('#app');
    if (app) app.dataset.sidebar = pref;
    if (pref === 'expanded') applyCollapsed(false);
    else if (pref === 'collapsed') applyCollapsed(true);
    else applyCollapsed(readCollapsed());
  }

  // 界面语言：prefs 里有值就以它为准，空串表示跟随浏览器/上次手动选择。
  function applyLangPref(lang) {
    if (!lang || !window.I18N) return;
    if (I18N.currentLang() === lang) return;
    I18N.setLang(lang);
    repaintForLang();
  }

  // 通知分区红点：有失败投递时提醒一下。
  // 条数取自后端的 fail（按全部记录统计），不能就地数 payload.items ——
  // 那是当前筛选下的前若干条，切到「成功」时会数出 0，红点就自己灭了。
  function paintNotifyDot() {
    var dot = $('#setNotifyDot');
    if (!dot) return;
    var payload = deliveryPayload();
    dot.hidden = !(payload && Number(payload.fail));
  }

  function openSidebar() {
    $('#sidebar').classList.add('open');
    $('#scrim').classList.add('open');
  }

  function closeSidebar() {
    $('#sidebar').classList.remove('open');
    $('#scrim').classList.remove('open');
  }

  /* ---------------------------------------------------------- 初始化 */

  // 面板不再有自己的登录页：没有会话时后端直接放行只读请求，这里也直接进主界面。
  function enterApp() {
    return api('meta').then(function (meta) {
      state.meta = meta;
      state.prefs = meta.prefs;
      setVersionLine((meta.app && meta.app.version) ||
        (state.session && state.session.version) || '');
      paintSideIcons();
      state.logOpts.lines = meta.prefs.logLines || 400;
      applyTheme(meta.prefs.theme || 'auto');
      applyDensity(meta.prefs.density);
      applySidebarPref(meta.prefs.sidebar);
      applyLangPref(meta.prefs.lang);
      $('#app').classList.add('ready');
      resumePendingUpgrade();
      // 首次渲染完成后再撤掉首屏占位，避免中间闪一下空白
      var splash = $('#bootSplash');
      // 预取通知设置，以便启用浏览器通知时立即开始轮询
      api('notifications').then(function (data) {
        state.notifications = data;
        restartBrowserNotify();
      }).catch(function () { /* 通知接口不可用不影响主流程 */ });
      return refresh().finally(function () { if (splash) splash.hidden = true; });
    });
  }

  /* 刷新之后接着跟这次升级。
     升级要卸载重装，页面必然被打断一次；如果用户在这期间刷新了页面
     （或者浏览器自己重载了），旧代码就再也不知道「刚才有个升级在跑」——
     面板回来了却什么都不说，只能靠用户自己去点检查更新。
     sessionStorage 里留着升级前的版本号，这里比对一次：版本变了说明升级成了，
     没变就继续轮询到它变或超时。 */
  function resumePendingUpgrade() {
    var before = '';
    try { before = sessionStorage.getItem('f2b-upgrading') || ''; } catch (e) { return; }
    if (!before) return;

    // 先看服务端有没有「这一轮已经成功」的记录。这一步必须放在版本号比较之前：
    // 装完的版本号可能仍然等于 before（包内版本号与 manifest 不一致时就会这样），
    // 只看版本号会误判成「还在升级」，于是重载后又开一轮轮询、又触发一次刷新，
    // 变成反复自我刷新的循环，用户看到的就是「更新完卡住 / 页面一直闪」。
    api('update/progress').then(function (prog) {
      var outcome = String((prog && prog.outcome) || '');
      var now = (state.meta && state.meta.app && state.meta.app.version) || '';
      var changed = !!(now && now !== before);
      if (outcome === 'succeeded' || changed) {
        // 升级已经完成：清掉标记，正常进入新版本，不再挂遮罩。
        try { sessionStorage.removeItem('f2b-upgrading'); } catch (e) { /* ignore */ }
        if (outcome === 'succeeded') {
          var v = now || (prog && prog.current) || '';
          toast(t('update.done', { v: v }), 'ok');
        }
        return;
      }
      // 版本没变且服务端也没说成功：确实还在升级途中，接着显示遮罩与轮询。
      // 这里不动 ignoreAttempt：页面已经重载过，上一轮的编号无从得知，重载后
      // 读到的是服务端当前状态 —— 它若说失败，那就是这一轮的结论。
      state.update.before = before;
      openUpOverlay(t('update.upgrading'));
      paintUpStage(t('update.installingWait'));
      pollUpdateProgress();
    }).catch(function () {
      // 读不到就按老逻辑走：遮罩挂上，让轮询自己去判断。
      state.update.before = before;
      openUpOverlay(t('update.upgrading'));
      paintUpStage(t('update.installingWait'));
      pollUpdateProgress();
    });
  }

  /* ------------------------------------------------------- 概览自动刷新 */

  // 概览页 30s 轮询；页面不可见时停掉定时器，切回来若距上次刷新超过 30s 立刻补刷。
  // 「上次刷新时间」只在真正拉成功后才更新，避免一次失败让补刷再等一整轮。
  var AUTO_REFRESH_MS = 30000;
  var autoTimer = null;
  var lastAutoRefreshAt = 0;

  function stopAutoRefresh() {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  }

  function startAutoRefresh() {
    if (autoTimer) return;
    autoTimer = setInterval(function () {
      if (document.hidden || state.view !== 'dashboard') { stopAutoRefresh(); return; }
      silentRefresh();
    }, AUTO_REFRESH_MS);
  }

  // 自动刷新走静默路径：不弹 toast、不切登录态，失败就等下一轮
  function silentRefresh() {
    if (state.view !== 'dashboard') return;
    api('overview').then(function (data) {
      if (state.view !== 'dashboard') return;
      state.overview = data;
      lastAutoRefreshAt = Date.now();
      renderDashboard();
      updateBadge();
    }).catch(function (err) {
      if (err && err.status === 401) { stopAutoRefresh(); }
    });
  }

  function syncAutoRefresh() {
    if (state.view === 'dashboard' && !document.hidden) {
      if (!lastAutoRefreshAt) lastAutoRefreshAt = Date.now();
      startAutoRefresh();
    } else {
      stopAutoRefresh();
    }
  }

  function onVisibilityChange() {
    if (document.hidden) {
      stopAutoRefresh();
      return;
    }
    // 切回前台：距上次成功检查超过 30 分钟就补查一次（不进更新页也能收到红点）
    if (updateCheckDue()) checkUpdate(false);
    if (state.view !== 'dashboard') return;
    // 切回来发现已经过期（后台超过 30s）：立刻补刷一次，再恢复轮询
    if (Date.now() - lastAutoRefreshAt > AUTO_REFRESH_MS) silentRefresh();
    startAutoRefresh();
  }

  /* ------------------------------------------------------------- 路由 */

  // 四个配置页并入设置页之后，「当前是不是在通知 / 存储 / 更新」不再等于
  // 「state.view 是不是那个名字」：这些渲染函数现在挂在设置页的分区里，
  // 异步回来时要用它判断该不该重绘，否则数据回来了界面不动。
  function inSettingsTab(tab) {
    return state.view === 'settings' && state.setTab === tab;
  }

  // 地址栏形如 #settings/notify；其余视图仍是 #jails。
  function viewHash(view, tab) {
    if (view !== 'settings') return view;
    return 'settings/' + (tab || state.setTab || 'panel');
  }

  // 配置页内部切分区：只改 hash 与重绘，不重进视图（不重新拉整页数据）。
  function setSettingsTab(id) {
    if (SET_TABS.indexOf(id) < 0) id = 'panel';
    if (state.setTab === id) return;
    state.setTab = id;
    try {
      // replaceState 而不是写 hash：否则会多出一条历史记录，用户点后退期望
      // 回到上一个页面，却只是在设置页的分区之间来回跳。
      history.replaceState(null, '', '#' + viewHash('settings', id));
    } catch (e) { location.hash = viewHash('settings', id); }
    // 先画标签条与占位，再去拉这个分区的数据：切标签是瞬时的，
    // 数据没到也不该整页空着。
    renderSettings();
    var tasks = loadSettingsTab(id);
    if (!tasks.length) return;
    Promise.all(tasks).then(function () {
      if (state.view === 'settings' && state.setTab === id) renderSettings();
    }).catch(function (err) {
      if (state.view === 'settings' && state.setTab === id) toast(localizeErr(err, 'err.switchSectionFailed', { detail: err && err.message }), 'err');
    });
  }

  // fn-knock 页内切分区：与设置页同样的做法，只重绘这一页，不重进视图。
  // 「黑名单」那块的数据按需拉，切过去才发请求。
  function setFnkTab(id) {
    if (FNK_TABS.indexOf(id) < 0) id = 'mode';
    if (state.fnkTab === id) return;
    state.fnkTab = id;
    renderFnknock();
    if (id === 'list') {
      loadFnkBlacklist().then(function () {
        if (state.view === 'fnknock' && state.fnkTab === 'list') renderFnknock();
      }).catch(function (err) { toast(localizeErr(err, 'err.switchSectionFailed', { detail: err && err.message }), 'err'); });
    }
  }

  // 从 hash 解析出 { view, tab }。旧 hash 在这里一次性重定向掉。
  function parseHash(hash) {
    var raw = String(hash || '').replace(/^#/, '');
    if (!raw) return { view: '', tab: '' };
    var parts = raw.split('/');
    var head = parts[0];
    var tab = parts[1] || '';
    if (LEGACY_VIEW_HASH[head]) {
      return { view: 'settings', tab: LEGACY_VIEW_HASH[head], legacy: true };
    }
    if (head === 'settings') {
      if (SET_TABS.indexOf(tab) < 0) tab = 'panel';
      return { view: 'settings', tab: tab };
    }
    return { view: head, tab: '' };
  }

  function paintPageTitle() {
    var title = $('#pageTitle');
    if (!title) return;
    // 顶栏只写视图名。设置页不再拼「· 分区」后缀：当前在哪个分区
    // 由标签条自己高亮显示，标题里再写一遍是重复的。
    title.textContent = VIEW_TITLES[state.view] || 'Fail2ban';
  }

  function setView(view, tab) {
    state.view = view;
    if (view !== 'logs') { stopLogTimer(); stopLogFit(); }
    if (view !== 'dashboard') stopAutoRefresh();
    if (view === 'settings') {
      state.setTab = SET_TABS.indexOf(tab) >= 0 ? tab : (state.setTab || 'panel');
    }
    Array.prototype.forEach.call($('#tabs').children, function (btn) {
      btn.classList.toggle('active', btn.dataset.view === view);
    });
    paintPageTitle();
    closeSidebar();
    location.hash = viewHash(view, state.setTab);
    syncAutoRefresh();
    lastAutoRefreshAt = view === 'dashboard' ? Date.now() : lastAutoRefreshAt;
    refresh();
  }

  function render() {
    switch (state.view) {
      case 'jails': renderJails(); break;
      case 'bans': renderBans(); break;
      case 'filters': renderFilters(); break;
      case 'fnknock': renderFnknock(); break;
      case 'settings': renderSettings(); break;
      case 'logs': renderLogs(true); break;
      default: renderDashboard();
    }
  }

  /* spinning=true 只有「用户点了顶栏刷新」才传。
     别的地方（封禁后重载、切页、定时刷新）调 refresh() 是顺带重画，
     那些时候让按钮转圈并锁住 600ms 只会碍事 —— 用户没点它，它却在动。 */
  function refresh(spinning) {
    /* 顶栏那个「刷新」是文字按钮，点下去到数据回来往往只有几十毫秒，
       肉眼几乎看不出发生过什么。这里给它挂 .refreshing（显示小转圈 + 锁住
       重复点击），并保证至少显示 SPIN_MIN 毫秒 —— 否则快的时候一帧就闪没了。
       返回的 Promise 在动画结束后才 resolve，调用方照旧可以 then。 */
    var btn = spinning ? $('#btnRefresh') : null;
    var started = Date.now();
    var SPIN_MIN = 600;
    if (btn) {
      if (btn.disabled) return Promise.resolve();
      btn.disabled = true;
      btn.classList.add('refreshing');
    }
    function release() {
      if (!btn) return Promise.resolve();
      var waited = Date.now() - started;
      var left = Math.max(0, SPIN_MIN - waited);
      return new Promise(function (resolve) {
        setTimeout(function () {
          btn.classList.remove('refreshing');
          btn.disabled = false;
          resolve();
        }, left);
      });
    }
    /* 注：按钮从 .btn.sm 换成 .icon-btn 之后，.refreshing 的样式也跟着换了
       实现（图标自身旋转，class 名不变），这里不需要改逻辑。 */
    // 顶栏那个服务徽标的数据源是 /api/service，每个页面都要取一次。
    // 这里之前是「tasks = [...]」直接赋值，switch 里一覆盖就丢了，
    // 于是直接停在某个页面时徽标永远停在「检测中…」。
    var viewTasks;
    var seed = state.overview ? [] : [api('service').then(function (info) {
      state.overview = { fail2ban: info, jails: [], summary: {}, system: {} };
    })];
    switch (state.view) {
      case 'dashboard':
        viewTasks = [api('overview').then(function (d) {
          state.overview = d;
          lastAutoRefreshAt = Date.now();
        })];
        break;
      case 'jails':
        // withStatus=1：列表要显示 当前封禁 / 累计封禁 / 失败次数 三列。
        // 未运行的 Jail 后端不返回 status，表格里显示「—」。
        viewTasks = [api('jails?scope=all&withStatus=1').then(function (d) { state.jails = d.jails; })];
        break;
      case 'bans':
        viewTasks = [api('jails?scope=active').then(function (d) {
          state.jails = d.jails;
          if (!state.bans.jail && d.jails.length) state.bans.jail = d.jails[0].name;
          // 「全部 Jail」是汇总视图，不依赖单个 Jail 是否还在运行
          if (state.bans.jail && state.bans.jail !== BAN_ALL &&
              !d.jails.some(function (j) { return j.name === state.bans.jail; })) {
            state.bans.jail = d.jails.length ? d.jails[0].name : BAN_ALL;
          }
          if (state.bans.jail) return loadBanStatus(state.bans.jail);
        })];
        break;
      case 'filters':
        viewTasks = [api('filters').then(function (d) {
          state.filters = d.filters;
          state.filterTemplates = d.templates || [];
        })];
        break;
      case 'settings':
        viewTasks = loadSettingsTab(state.setTab);
        break;
      case 'fnknock':
        viewTasks = [api('fnknock').then(function (d) { state.fnknock = d; })];
        // 黑名单分页数据只在「黑名单」那块才需要，别的分区不用先拉一次
        if (state.fnkTab === 'list') viewTasks.push(loadFnkBlacklist());
        break;
      case 'logs':
        viewTasks = [loadLogs(), api('overview').then(function (d) { state.overview = d; })];
        break;
      default:
        viewTasks = [];
    }
    updateBadge();
    return Promise.all(seed.concat(viewTasks || [])).then(function () {
      render();
      updateBadge();
      if (state.view === 'dashboard') lastAutoRefreshAt = Date.now();
      syncAutoRefresh();
    }).catch(function (err) {
      // 页面数据没取到也要把已经拿到的服务状态画出来，否则一片空白
      render();
      updateBadge();
      toast(localizeErr(err, 'err.loadFailed', { detail: err && err.message }), 'err');
    }).then(release, release);
  }

  // 徽章的结构固定成「圆点 + 文字」两层，只改这两层的内容与类名：
  // 窄屏正是靠保留圆点、把文字那层收掉来把徽章压成一个状态点的，
  // 所以这里不能再用 innerHTML 整个重写真个徽章的内部结构。
  function updateBadge() {
    var badge = $('#svcBadge');
    var info = state.overview && state.overview.fail2ban;
    if (!info) return;
    var text = $('#svcBadge .badge-text');
    var dot = $('#svcBadge .dot');
    if (!badge || !text || !dot) return;
    if (!info.installed) {
      badge.className = 'badge danger';
      dot.className = 'dot err';
      text.textContent = t('common.notInstalled');
    } else if (info.running) {
      badge.className = 'badge ok';
      dot.className = 'dot on';
      text.textContent = t('jail.scopeActive');
    } else {
      badge.className = 'badge warn';
      dot.className = 'dot warn';
      text.textContent = t('common.stopped');
    }
    var navBadge = $('#navBanCount');
    var summary = state.overview.summary;
    if (navBadge && summary && typeof summary.bannedIps === 'number') {
      navBadge.textContent = summary.bannedIps > 0 ? String(summary.bannedIps) : '';
    }
  }

  /* ------------------------------------------------------------- 概览 */

  // systemctl is-active 的原样输出 → 徽章。只认得出「正在跑」与「没在跑」两类，
  // 其余（unknown / not-installed / 空）当作无从判断，用灰而不是硬套橙 ——
  // 那说明面板根本没拿到 systemd 的答复，不是服务本身有问题。
  var SYSTEMD_OK = { active: 1, reloading: 1, activating: 1 };
  var SYSTEMD_BAD = { inactive: 1, failed: 1, deactivating: 1 };

  function systemdBadge(raw) {
    var text = String(raw || '').trim();
    if (!text || text === '—') return '<span class="badge muted">—</span>';
    if (SYSTEMD_OK[text]) return '<span class="badge ok">' + esc(text) + '</span>';
    if (SYSTEMD_BAD[text]) return '<span class="badge warn">' + esc(text) + '</span>';
    return '<span class="badge muted">' + esc(text) + '</span>';
  }

  function renderDashboard() {
    var data = state.overview;
    var host = $('#view');
    if (!data) { host.innerHTML = t('fnk.loadingInline'); return; }

    var info = data.fail2ban;
    var sum = data.summary;
    var html = '';

    if (!info.installed) {
      html += '<div class="banner danger"><div class="banner-body">' +
        t('dash.installBlock') +
        t('dash.notInstalledBody') +
        t('dash.installButton');
    }

    html += '<div class="grid cols-4">' +
      statCard(t('dash.statJails'), sum.activeJails, t('dash.statJailsSub', { configured: sum.configuredJails, enabled: sum.enabledJails })) +
      statCard(t('dash.statBans'), sum.bannedIps, t('dash.statBansSub')) +
      statCard(t('dash.statTotal'), sum.totalBanned, t('dash.statTotalSub')) +
      statCard(t('dash.statFailed'), sum.totalFailed, t('dash.statFailedSub', { n: sum.currentlyFailed })) +
      '</div>';

    // 服务状态
    var svcState = info.service || {};
    html += '<div class="grid cols-2">' +
      t('dash.serviceTitleInline') +
      '<dl class="kv">' +
      kv(t('notify.colStatus'), info.installed
        ? '<span class="badge ' + (info.running ? 'ok' : 'warn') + '">' +
          (info.running ? t('jail.scopeActive') : t('jail.noneRunning')) + '</span>'
        : t('dash.badgeNotInstalled')) +
      // systemd 也走同一套徽章：unit 正在运行是正常态（绿），
      // 停着或失败是未就绪态（橙），拿不到值才灰。值是 systemctl 的原样输出
      // （active / inactive / failed / unknown），不翻译 —— 排查故障时
      // 用户要跟命令行输出对得上，换成中文反而对不上。
      kv('systemd', systemdBadge(svcState.raw)) +
      // 键值清单里的状态统一走徽章：正常=绿、异常/未就绪=橙、无从判断=灰。
      // 之前「开机自启」直接输出纯文本，同一张卡里一半是彩字一半是黑字，看不出哪个是状态。
      kv(t('dash.autostart'), svcState.enabled
        ? '<span class="badge ok">' + t('jail.scopeEnabled') + '</span>'
        : '<span class="badge warn">' + t('notify.pollDisabled') + '</span>') +
      kv(t('dash.version'), esc(info.version || '—')) +
      kv(t('dash.socket'), '<span class="mono">' + esc(info.socket || '—') + '</span>') +
      kv(t('dash.client'), '<span class="mono">' + esc(info.client || '—') + '</span>') +
      '</dl>' +
      '<div class="toolbar" style="margin:14px 0 0">' +
      '<button class="btn" data-act="svc" data-svc="start" ' + (info.installed ? '' : 'disabled') + (">" + t('common.start') + "</button>") +
      '<button class="btn" data-act="svc" data-svc="stop" ' + (info.running ? '' : 'disabled') + (">" + t('common.stop') + "</button>") +
      '<button class="btn" data-act="svc" data-svc="restart" ' + (info.installed ? '' : 'disabled') + (">" + t('common.restart') + "</button>") +
      '<button class="btn" data-act="svc" data-svc="reload" ' + (info.running ? '' : 'disabled') + (">" + t('common.reload') + "</button>") +
      '</div></div>' +

      ("<div class=\"card\"><h3>" + t('dash.envTitle') + "</h3><dl class=\"kv\">") +
      kv(t('dash.panelVersion'), esc((data.app && data.app.version) || '—')) +
      kv(t('dash.os'), esc((data.system.os || '') + ' ' + (data.system.osVersion || ''))) +
      kv(t('dash.kernel'), esc(data.system.kernel || '—')) +
      kv(t('dash.arch'), esc(data.system.arch || '—')) +
      kv(t('dash.hostname'), esc(data.system.hostname || '—')) +
      kv(t('dash.uptime'), esc(fmtUptime(data.system))) +
      kv('Python', esc(data.system.python || '—')) +
      kv(t('dash.colLogFile'), '<span class="mono">' + esc(data.logFile || t('common.notFound')) + '</span>') +
      '</dl></div></div>';

    // 活跃 Jail：排序由标题右侧的独立控件驱动（字段 + 升降序）
    var dashSort = state.dashSort;
    var dashJails = sortDashboardJails(data.jails, dashSort);
    html += ("<div class=\"card\"><h3>" + t('dash.jailsTitle') +
      '<span class="h3-grow"></span>' +
      sortControl('dash', [
        ['name', t('jail.colName')],
        ['count', t('dash.colBans')],
        ['total', t('dash.colTotal')],
        ['failed', t('dash.colFailed')]
      ], dashSort) + "</h3>");
    if (!data.jails.length) {
      html += t('dash.noJailsInline');
    } else {
      html += jailTableHtml(dashJails, 'bans');
    }
    html += '</div>';

    host.innerHTML = html;
  }

  /* ---------------------------------------------------------- 排序控件 */

  /* 排序从表头挪到标题右侧的独立控件（字段下拉 + 升降序按钮）：
     列宽固定后表头里的点击区与列名对不齐，容易点错列的箭头。
     三个列表各有自己的排序状态，用 scope 区分。 */
  var SORT_ASC_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M6 11l6-6 6 6"/></svg>';
  var SORT_DESC_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M6 13l6 6 6-6"/></svg>';

  function sortStateOf(scope) {
    if (scope === 'dash') return state.dashSort;
    if (scope === 'jail') return state.jailOpts.sort;
    return state.bans.sort;
  }

  function rerenderSort(scope) {
    if (scope === 'dash' && state.view === 'dashboard') renderDashboard();
    else if (scope === 'jail' && state.view === 'jails') renderJails();
    else if (scope === 'ban' && state.view === 'bans') renderBans();
  }

  // options: [[key, label], …]
  function sortControl(scope, options, sort) {
    var up = sort.dir === 'asc';
    var tip = up ? t('common.sortAsc') : t('common.sortDesc');
    var html = '<div class="sort-ctrl">' +
      '<select class="sort-key" data-sortkey="' + scope + '" aria-label="' + esc(t('common.sortBy')) + '">';
    options.forEach(function (item) {
      html += '<option value="' + esc(item[0]) + '"' +
        (sort.key === item[0] ? ' selected' : '') + '>' + esc(item[1]) + '</option>';
    });
    html += '</select>' +
      '<button type="button" class="icon-btn sort-dir" data-act="sort-dir" data-scope="' + scope + '"' +
      ' title="' + esc(tip) + '" aria-label="' + esc(tip) + '">' +
      (up ? SORT_ASC_ICON : SORT_DESC_ICON) + '</button></div>';
    return html;
  }

  // 切换字段时给一个合理的初始方向：文本类升序，计数/时间类降序（先看最大的）
  function defaultSortDir(scope, key) {
    return (key === 'name' || key === 'ip') ? 'asc' : 'desc';
  }

  // 概览表排序：数字列降序（最多的排前面）更符合直觉，名称列升序
  var DASH_SORT_KEYS = {
    name: function (jail) { return String(jail.name || ''); },
    count: function (jail) { return (jail.status && jail.status.currentlyBanned) || 0; },
    total: function (jail) { return (jail.status && jail.status.totalBanned) || 0; },
    failed: function (jail) { return (jail.status && jail.status.totalFailed) || 0; }
  };

  function sortDashboardJails(list, sort) {
    var pick = DASH_SORT_KEYS[sort.key] || DASH_SORT_KEYS.name;
    var dir = sort.dir === 'desc' ? -1 : 1;
    return list.slice().sort(function (a, b) {
      var result = cmpValues(pick(a), pick(b));
      if (!result) return cmpValues(a.name, b.name);
      return result * dir;
    });
  }

  function statCard(label, value, foot) {
    return '<div class="stat"><div class="label">' + esc(label) + '</div>' +
      '<div class="value">' + esc(value) + '</div>' +
      '<div class="foot">' + esc(foot) + '</div></div>';
  }

  function kv(key, value) {
    return '<dt>' + esc(key) + '</dt><dd>' + value + '</dd>';
  }

  /* 三种状态各一个徽章，各自占一列（表格里并列显示，不再叠在名称下面）。
     徽章文案本身带 <span class="badge …">，不在这里拼容器。 */
  function managedBadge(jail) {
    if (jail.managed) return t('jail.badgeManaged');
    if (jail.preset) return t('jail.badgePreset');
    return t('jail.badgeCustom');
  }

  function enabledBadge(jail) {
    return jail.enabled ? t('jail.badgeEnabled') : t('jail.badgeDisabled');
  }

  /* 运行状态只表达「引擎此刻是否在跑这个 Jail」，与「是否启用」是两回事：
     停掉一个已启用的 Jail 之后它仍然启用，只是没在运行。 */
  function runStateBadge(jail) {
    if (jail.active) return t('dash.badgeRunning');
    return t('jail.badgeNotRunning');
  }

  // 概览与 Jail 管理两个页面列的是同一批字段，共用一套表头和行模板：
  // 各写一份的结果就是「概览里徽章挤在名称下面、Jail 管理里拆成三列」这种不一致。
  // actions 决定右侧按钮：Jail 管理给「配置 / 日志 / 启动(停止)」，
  // 概览给「配置 / 封禁」—— 一键跳到封禁页并带上该 Jail。
  function jailTableHtml(list, actions) {
    var html = '<div class="table-wrap"><table class="fixed jail-table"><thead><tr>' +
      '<th class="c-jail">' + t('jail.colName') + '</th>' +
      ("<th class=\"c-managed\">" + t('jail.colManaged') + "</th>") +
      ("<th class=\"c-enabled\">" + t('jail.colEnabled') + "</th>") +
      ("<th class=\"c-runstate\">" + t('jail.colRunState') + "</th>") +
      ('<th class="c-count hide-md">maxretry</th>' +
       '<th class="c-count hide-md">findtime</th>' +
       '<th class="c-count hide-md">bantime</th>' +
       "<th class=\"c-sum\">" + t('dash.colBans') + "</th>" +
       "<th class=\"c-sum\">" + t('dash.colTotal') + "</th>" +
       "<th class=\"c-sum\">" + t('dash.colFailed') + "</th>" +
       "<th class=\"c-acts\">" + t('common.actions') + "</th>") +
      '</tr></thead><tbody>';
    list.forEach(function (jail) {
      var jst = jail.status || {};
      var acts = actions === 'bans'
        ? '<button class="btn sm" data-act="jail-edit" data-name="' + esc(jail.name) + ("\">" + t('common.config') + "</button>") +
          '<button class="btn sm" data-act="view-bans" data-name="' + esc(jail.name) + ("\">" + t('common.ban') + "</button>")
        : '<button class="btn sm" data-act="jail-edit" data-name="' + esc(jail.name) + ("\">" + t('common.config') + "</button>") +
          '<button class="btn sm" data-act="jail-log" data-name="' + esc(jail.name) + ("\">" + t('common.logs') + "</button>") +
          (jail.active
            ? '<button class="btn sm" data-act="jail-stop" data-name="' + esc(jail.name) + ("\">" + t('common.stop') + "</button>")
            : '<button class="btn sm" data-act="jail-start" data-name="' + esc(jail.name) + ("\">" + t('common.start') + "</button>"));
      html += '<tr>' +
        '<td class="c-jail"><strong>' + esc(jail.name) + '</strong></td>' +
        '<td class="c-managed">' + managedBadge(jail) + '</td>' +
        '<td class="c-enabled">' + enabledBadge(jail) + '</td>' +
        '<td class="c-runstate">' + runStateBadge(jail) + '</td>' +
        '<td class="c-count hide-md">' + esc(jail.values.maxretry || '—') + '</td>' +
        '<td class="c-count hide-md mono">' + esc(jail.values.findtime || '—') + '</td>' +
        '<td class="c-count hide-md mono">' + esc(jail.values.bantime || '—') + '</td>' +
        // 未运行的 Jail 后端不给 status，整列显示「—」而不是假 0
        '<td class="c-sum">' + (jail.status ? (jst.currentlyBanned || 0) : '—') + '</td>' +
        '<td class="c-sum">' + (jail.status ? (jst.totalBanned || 0) : '—') + '</td>' +
        '<td class="c-sum">' + (jail.status ? (jst.totalFailed || 0) : '—') + '</td>' +
        '<td class="c-acts"><div class="cell-actions">' + acts + '</div></td></tr>';
    });
    return html + '</tbody></table></div>';
  }

  /* --------------------------------------------------------- Jail 管理 */

  function renderJails() {
    var host = $('#view');
    var opts = state.jailOpts;
    var sort = opts.sort;
    var list = state.jails.filter(function (jail) {
      if (opts.scope === 'managed' && !jail.managed) return false;
      if (opts.scope === 'active' && !jail.active) return false;
      if (opts.scope === 'enabled' && !(jail.enabled || jail.active)) return false;
      if (opts.search) {
        var needle = opts.search.toLowerCase();
        if ((jail.name + ' ' + (jail.values.filter || '') + ' ' + (jail.values.logpath || ''))
            .toLowerCase().indexOf(needle) < 0) return false;
      }
      return true;
    });
    list = sortJailList(list, sort);

    // 顶部一行放完：搜索、作用域、条数，最右是「新建 Jail」。
    // 原来「新建 Jail」单独占一行、搜索那组再占一行，两行各自都只用了一半宽度，
    // 而中间空出来的地方什么也没有。
    var html = '<div class="toolbar jail-bar">' +
      ("<input type=\"text\" id=\"jailSearch\" class=\"toolbar-search jail-search\" placeholder=\"" + t('jail.searchPlaceholder') + "\" value=\"") + esc(opts.search) + '">' +
      '<select id="jailScope" class="jail-scope">' +
      option('enabled', t('jail.scopeEnabled'), opts.scope) +
      option('active', t('jail.scopeActive'), opts.scope) +
      option('managed', t('jail.scopeManaged'), opts.scope) +
      option('all', t('jail.scopeAll'), opts.scope) +
      '</select>' +
      // 用 common.count 而不是 common.countInline：后者自带一个 </div>，
      // 会把这条工具栏提前闭合，后面的 spacer 与「新建 Jail」于是掉到容器外面。
      "<span class=\"hint jail-count\">" + t('common.count', { n: list.length }) + "</span>" +
      '<div class="spacer"></div>' +
      ("<button class=\"btn primary\" data-act=\"jail-new\">+ " + t('jail.newTitle') + "</button>") +
      '</div>' +
      ("<div class=\"card\"><h3>" + t('jail.listTitle') + '<span class="h3-grow"></span>' +
        sortControl('jail', [
          ['name', t('jail.colName')],
          ['count', t('dash.colBans')],
          ['total', t('dash.colTotal')],
          ['failed', t('dash.colFailed')]
        ], sort) + "</h3>");

    if (!list.length) {
      html += t('jail.emptyFilteredInline') + '</div>';
    } else {
      // 过滤器与日志文件不在这里列：两者都是 fail2ban 的变量引用
      // （%(__name__)s[mode=%(mode)s] 这种），一行就要两百多像素，
      // 挤进来会把这个十一列的表撑出卡片、后面几列跟着被截断。
      // 它们仍然可以在「配置」抽屉里看到和修改，搜索也照样能命中。
      html += jailTableHtml(list, 'manage') + '</div>';
    }
    host.innerHTML = html;
  }

  // Jail 列表排序键：名称取字符串，其余取实时 status（未运行 = 0）
  var JAIL_SORT_KEYS = {
    name: function (jail) { return String(jail.name || ''); },
    count: function (jail) { return (jail.status && jail.status.currentlyBanned) || 0; },
    total: function (jail) { return (jail.status && jail.status.totalBanned) || 0; },
    failed: function (jail) { return (jail.status && jail.status.totalFailed) || 0; }
  };

  function sortJailList(list, sort) {
    var pick = JAIL_SORT_KEYS[sort.key] || JAIL_SORT_KEYS.name;
    var dir = sort.dir === 'desc' ? -1 : 1;
    return list.slice().sort(function (a, b) {
      var result = cmpValues(pick(a), pick(b));
      if (!result) return cmpValues(a.name, b.name);
      return result * dir;
    });
  }

  function option(value, label, current) {
    return '<option value="' + esc(value) + '"' + (String(current) === String(value) ? ' selected' : '') +
      '>' + esc(label) + '</option>';
  }

  /* --------------------------------------------------- Jail 编辑抽屉 */

  function findJail(name) {
    for (var i = 0; i < state.jails.length; i++) {
      if (state.jails[i].name === name) return state.jails[i];
    }
    return null;
  }

  var drawerCtx = { jail: null, channelId: null, jailLog: null, channelSecrets: {} };

  function isDrawerDirty() {
    var dirty = false;
    Array.prototype.forEach.call($('#drawerBody').querySelectorAll('[data-field]'), function (input) {
      var orig = input.dataset.orig === undefined ? '' : input.dataset.orig;
      if (String(input.value) !== orig) dirty = true;
    });
    return dirty;
  }

  function openJailEditor(name) {
    var jail = findJail(name);
    if (!jail) { toast(t('err.jailNotFound'), 'err'); return; }
    drawerCtx.jail = name;
    paintJailEditor(jail, name);
    // 列表数据不含实时状态，打开后再拉一次详情补齐封禁信息
    api('jails/' + encodeURIComponent(name)).then(function (detail) {
      if (drawerCtx.jail !== name) return;
      if (!$('#drawer').classList.contains('open')) return;
      if (isDrawerDirty()) return;
      paintJailEditor(detail, name);
    }).catch(function () { /* 详情拉取失败时保留已有界面 */ });
  }

  function paintJailEditor(jail, name) {
    // fail2ban 中 filter 缺省时取 Jail 名，这里补上以便界面显示有效值
    var view = Object.assign({}, jail.values);
    if (!view.filter) view.filter = name;
    var fields = (state.meta.jailFields || []).map(function (f) {
      return fieldHtml(f, view, jail.override, jail.inherited, jail.sources);
    }).join('');

    var body = '';
    if (jail.status && jail.status.ok) {
      body += ("<div class=\"section-title\">" + t('jail.stateTitle') + "</div>") +
        '<div class="grid cols-3">' +
        statCard(t('dash.colBans'), jail.status.currentlyBanned || 0, t('jail.statBansSub', { n: jail.status.totalBanned || 0 })) +
        statCard(t('dash.statFailed'), jail.status.currentlyFailed || 0, t('jail.statFailedSub', { n: jail.status.totalFailed || 0 })) +
        statCard(t('ban.monitorFiles'), (jail.status.fileList || []).length, (jail.status.fileList || [])[0] || '—') +
        '</div>';
      if ((jail.status.bannedIps || []).length) {
        body += ("<div class=\"section-title\">" + t('jail.bannedTitle') + "</div><div class=\"ip-list\">") +
          jail.status.bannedIps.map(function (ip) {
            return '<span class="ip-chip">' + esc(ip) +
              '<button data-act="unban" data-name="' + esc(name) + '" data-ip="' + esc(ip) + ("\" title=\"" + t('common.unban') + "\">✕</button></span>");
          }).join('') + '</div>';
      }
    }

    body += ("<div class=\"section-title\">Jail " + t('jail.paramsTitle') + "</div>") + fields;
    body += ("<div class=\"field\"><label>" + t('jail.manualBanLabel') + "</label>") +
      '<div style="display:flex;gap:8px">' +
      ("<input type=\"text\" id=\"manualIp\" placeholder=\"" + t('jail.manualBanPlaceholder') + "\">") +
      '<button class="btn" data-act="ban" data-name="' + esc(name) + ("\">" + t('common.ban') + "</button></div>") +
      ("<div class=\"help\">" + t('jail.manualBanHelp') + "</div></div>");

    body += ("<details class=\"raw\"><summary>" + t('jail.rawSummary') + "</summary><pre>") +
      esc(rawSnippet(jail)) + '</pre></details>';

    var foot = '<button class="btn danger ghost" data-act="jail-reset" data-name="' + esc(name) + ("\">" + t('jail.unmanage') + "</button>") +
      '<div class="spacer"></div>' +
      // 抽屉里直接看该 Jail 的 logpath 尾部，不用回列表页
      '<button class="btn" data-act="jail-log" data-name="' + esc(name) + ("\">" + t('common.viewLogs') + "</button>") +
      ("<button class=\"btn\" data-act=\"drawer-close\">" + t('common.cancel') + "</button>") +
      '<button class="btn primary" data-act="jail-save" data-name="' + esc(name) + ("\">" + t('common.saveApply') + "</button>");

    openDrawer((t('jail.drawerPrefix') + " ") + name, body, foot);
  }

  /* ------------------------------------------------------ 单 Jail 日志 */

  // 抽屉里的日志区：GET /api/jails/<name>/log?lines=200
  // 后端失败（400 未配置 logpath / 404 文件不存在）会把 error 文案直接展示出来，
  // 不让它变成一句「加载失败」——用户需要知道是配置问题还是文件问题。
  function jailsLogBody(data) {
    var files = data.files || [];
    var lines = data.lines || [];
    var missing = data.missing || [];
    return '<div class="toolbar" style="margin-bottom:10px">' +
      t('log.logHintInline', { n: lines.length }) +
      (data.truncated ? t('jail.badgeTruncated') : '') +
      '<div class="spacer" style="flex:1"></div>' +
      '<button class="btn sm" data-act="jail-log-refresh" data-name="' + esc(data.jail || '') +
      ("\">" + t('common.refresh') + "</button></div>") +
      '<dl class="kv">' +
      kv(t('dash.colLogFile'), '<span class="mono">' + esc(files.join(t('common.dunhao')) || '—') + '</span>') +
      (missing.length
        ? kv(t('common.notFound'), '<span class="mono">' + esc(missing.join(t('common.dunhao'))) + '</span>')
        : '') +
      '</dl>' +
      (lines.length
        ? '<div class="log-box" id="jailLogBox" style="margin-top:12px">' +
          esc(lines.join('\n')) + '</div>'
        : t('jail.logEmptyInline'));
  }

  function openJailLog(name) {
    var body = ("<div class=\"section-title\">" + t('jail.logReading') + "</div>") +
      ("<div class=\"empty\"><span class=\"spinner\"></span> " + t('jail.logReadingPrefix') + " <span class=\"mono\">") +
      esc(name) + ("</span> " + t('jail.logTailSuffix') + "</div>");
    var foot = '<div class="spacer"></div>' +
      ("<button class=\"btn\" data-act=\"drawer-close\">" + t('common.close') + "</button>");
    openDrawer((t('jail.logTitlePrefix') + " ") + name, body, foot);
    // 从「配置 Jail」抽屉点进来时，要作废那边的上下文：
    // 否则它的详情回调（不脏就重绘）会把编辑器重新画回来，把日志盖掉
    drawerCtx.jail = null;
    drawerCtx.jailLog = name;
    loadJailLog(name);
  }

  function loadJailLog(name) {
    api('jails/' + encodeURIComponent(name) + '/log?lines=200').then(function (data) {
      if (!$('#drawer').classList.contains('open')) return;
      if (drawerCtx.jailLog !== name) return;
      $('#drawerBody').innerHTML = jailsLogBody(data);
      var box = $('#jailLogBox');
      if (box) box.scrollTop = box.scrollHeight;
    }).catch(function (err) {
      if (!$('#drawer').classList.contains('open')) return;
      if (drawerCtx.jailLog !== name) return;
      $('#drawerBody').innerHTML = '<div class="banner danger"><div class="banner-body">' +
        ("<strong>" + t('jail.logFailedTitle') + "</strong>") + esc(localizeErr(err, 'err.loadFailed', { detail: err && err.message })) + '</div></div>' +
        ("<div class=\"help\">" + t('jail.logFailedHelp1')) +
        (t('jail.logFailedHelp2') + "</div>");
    });
  }

  function rawSnippet(jail) {
    var lines = ['[' + jail.name + ']'];
    var override = jail.override || {};
    Object.keys(override).forEach(function (key) { lines.push(key + ' = ' + override[key]); });
    if (lines.length === 1) lines.push(t('jail.unmanagedComment'));
    return lines.join('\n');
  }

  function fieldHtml(field, values, override, inherited, sources) {
    var key = field.key;
    var hasOverride = Object.prototype.hasOwnProperty.call(override || {}, key);
    var value = values[key] === undefined ? '' : String(values[key]);
    var inh = (inherited || {})[key] || '';
    var source = (sources || {})[key];
    var sourceName = source ? String(source).split(/[\\/]/).pop() : '';

    var hint = '';
    if (hasOverride) {
      hint = inh ? t('jail.overriddenHint', { value: esc(inh) }) : (t('jail.overridden') + t('jail.overriddenSuffix'));
    } else if (inh) {
      hint = t('jail.inheritedFrom', { name: esc(sourceName), value: esc(inh) });
    } else if (sourceName) {
      hint = t('jail.sourcePrefix') + esc(sourceName);
    }

    var control;
    if (field.type === 'bool') {
      var on = isOn(value);
      control = '<div class="switch">' +
        switchToggle('data-toggle', key, on, tSrc(field.label)) +
        '<span class="hint" data-bool-label="' + esc(key) + '">' + (on ? t('common.enabled') : t('common.close')) +
        (hasOverride ? '' : t('common.inherited')) + '</span>' +
        (hasOverride ? '<button type="button" class="btn sm ghost" data-clear="' + esc(key) + ("\">" + t('jail.restoreInherit') + "</button>") : '') +
        '<input type="hidden" data-field="' + esc(key) + '" data-orig="' + esc(value) + '" value="' + esc(value) + '">' +
        '</div>';
    } else if (field.type === 'select') {
      control = '<select data-field="' + esc(key) + '" data-orig="' + esc(value) + '">' +
        '<option value=""' + (value === '' ? ' selected' : '') + (">" + t('common.inherited') + "</option>") +
        (field.options || []).map(function (opt) {
          return '<option value="' + esc(opt) + '"' + (String(value) === String(opt) ? ' selected' : '') +
            '>' + esc(opt) + '</option>';
        }).join('') + '</select>';
    } else {
      control = '<input type="' + (field.type === 'int' ? 'number' : 'text') + '" ' +
        'data-field="' + esc(key) + '" data-orig="' + esc(value) + '" value="' + esc(value) + '" ' +
        'placeholder="' + esc(tSrc(field.placeholder || '')) + '">';
    }

    return '<div class="field"><label>' + esc(tSrc(field.label)) + ' <span class="mono">' + esc(key) + '</span></label>' +
      control +
      (field.help ? '<div class="help">' + esc(tSrc(field.help)) + '</div>' : '') +
      (hint ? '<div class="merged-hint">' + hint + '</div>' : '') +
      '</div>';
  }

  function collectFields(root) {
    var values = {};
    Array.prototype.forEach.call(root.querySelectorAll('[data-field]'), function (input) {
      var key = input.dataset.field;
      var orig = input.dataset.orig === undefined ? '' : input.dataset.orig;
      var now = input.value === undefined ? '' : String(input.value);
      if (now !== orig) values[key] = now;
    });
    return values;
  }

  /* --------------------------------------------------------- 封禁管理 */

  // 「全部 Jail」汇总视图的哨兵值，避免与真实 Jail 名冲突
  var BAN_ALL = '__all__';

  function loadBanStatus(name) {
    if (!name) { state.bans.status = null; return Promise.resolve(); }
    if (name === BAN_ALL) {
      return api('bans').then(function (data) { state.bans.all = data; });
    }
    return api('jails/' + encodeURIComponent(name)).then(function (data) {
      state.bans.status = data.status || null;
    });
  }

  // 封禁列表的搜索 / 排序 / 勾选都在前端做：数据量小，不值得为它加接口参数
  function banSearchHit(text) {
    var needle = (state.bans.search || '').trim().toLowerCase();
    if (!needle) return true;
    return String(text || '').toLowerCase().indexOf(needle) >= 0;
  }

  function sortBanRecords(records, sort) {
    var dir = sort.dir === 'desc' ? -1 : 1;
    return records.slice().sort(function (a, b) {
      var result;
      if (sort.key === 'ip') result = cmpValues(ipSortKey(a.ip), ipSortKey(b.ip));
      else if (sort.key === 'expires') result = cmpValues(Number(a.expiresAt) || 0, Number(b.expiresAt) || 0);
      else result = cmpValues(String(a.ip || ''), String(b.ip || ''));
      if (!result) result = cmpValues(ipSortKey(a.ip), ipSortKey(b.ip));
      return result * dir;
    });
  }

  // 列表侧的三个控件（搜索 / 条数 / 排序）不再自成一行，而是接在顶部那条工具栏里。
  // 拆成两条时它们各自只占半行，翻页时要上下扫两遍才找得到搜索框或排序方向。
  function banListToolsHtml(total, shown) {
    return '<input type="text" id="banSearch" class="toolbar-search ban-search" ' +
      ("placeholder=\"" + t('ban.searchPlaceholder') + "\" value=\"") + esc(state.bans.search) + '">' +
      '<span class="hint ban-count">' + (shown === total ? t('common.count', { n: total })
        : t('ban.matched', { shown: shown, total: total })) + '</span>' +
      sortControl('ban', [
        ['ip', t('ban.colIp')],
        ['expires', t('ban.colExpires')]
      ], state.bans.sort);
  }

  // 顶部工具栏要显示条数，而条数取决于当前视图（单 Jail / 全部汇总）。
  // 两处的取数方式不同，但都要在渲染工具栏之前算出来，所以单独抽一支。
  function banCounts() {
    if (state.bans.jail === BAN_ALL) {
      var data = state.bans.all;
      var entries = (data && data.entries) || [];
      return { total: entries.length, shown: filteredBanRecords().length };
    }
    var st = state.bans.status;
    var ips = (st && st.bannedIps) || [];
    var jailName = String(state.bans.jail || '');
    return {
      total: ips.length,
      shown: ips.filter(function (ip) { return banSearchHit(ip + ' ' + jailName); }).length
    };
  }

  // 单 Jail 视图的 IP -> {bannedAt, expiresAt} 映射。
  // 后端给 status.banInfo（主）与 status.bans（备），字段缺失一律当没有。
  function singleBanMap(status) {
    var map = {};
    if (!status) return map;
    var info = status.banInfo;
    if (info && typeof info === 'object' && !Array.isArray(info)) {
      Object.keys(info).forEach(function (ip) {
        var rec = info[ip];
        if (rec && typeof rec === 'object') map[ip] = rec;
      });
    }
    if (Array.isArray(status.bans)) {
      status.bans.forEach(function (rec) {
        if (!rec || !rec.ip) return;
        if (!map[rec.ip]) map[rec.ip] = { bannedAt: rec.bannedAt, expiresAt: rec.expiresAt };
      });
    }
    return map;
  }

  /* 监控文件：先给条数，再折起来放路径清单。
     原先直接把整个列表用「、」拼成一行，日志按天切的场合有几十个文件 ——
     一屏全是路径，而用户真正想知道的「有没有在监控」反而看不出来。 */
  function monitorFilesHtml(files) {
    var list = files || [];
    if (!list.length) return '<span class="mono">—</span>';
    var shown = list.slice(0, 30).map(function (path) {
      return '<li class="mono">' + esc(path) + '</li>';
    }).join('');
    var more = list.length > 30
      ? '<li class="hint">' + t('ban.monitorFilesMore', { n: list.length - 30 }) + '</li>'
      : '';
    return '<span class="badge">' + t('unit.count', { n: list.length }) + '</span>' +
      '<details class="monitor-files"><summary>' + t('ban.monitorFilesShow') + '</summary>' +
      '<ul class="monitor-filelist">' + shown + more + '</ul></details>';
  }

  // 单 Jail 的封禁列表与监控信息
  function renderBanList(status) {
    var st = status || state.bans.status;
    if (!st) {
      return t('ban.jailNotRunningInline');
    }
    if (!st.ok) {
      return t('err.loadFailedInline', { detail: esc(st.error || t('common.unknownError')) });
    }
    var jailName = String(state.bans.jail || '');
    var banMap = singleBanMap(st);
    var all = (st.bannedIps || []).map(function (ip) {
      return {
        ip: ip,
        jails: [jailName],
        bannedAt: (banMap[ip] || {}).bannedAt,
        expiresAt: (banMap[ip] || {}).expiresAt
      };
    });
    var records = sortBanRecords(all.filter(function (item) {
      return banSearchHit(item.ip + ' ' + jailName);
    }), state.bans.sort);

    // 搜索 / 条数 / 排序已经并进页面顶部那条工具栏，这里直接出卡片。
    // 卡片与标题一起输出：i18n 改写时这里丢掉过 <div class="card"><h3> 前缀
    var html = '';
    html += ('<div class="card"><h3>' + t('ban.currentList', { shown: records.length, total: all.length })) + "</h3>";
    if (!all.length) {
      html += t('ban.noneBannedInline');
    } else if (!records.length) {
      html += t('ban.noMatchInline', { q: esc(state.bans.search) });
    } else {
      html += '<div class="table-wrap"><table class="fixed ban-table"><thead><tr>' +
        '<th class="c-ip">' + t('ban.colIp') + '</th>' +
        ("<th class=\"c-time\">" + t('ban.colBannedAt') + "</th>") +
        ("<th class=\"c-time\">" + t('ban.colExpires') + "</th>") +
        ("<th class=\"c-time\">" + t('ban.colRemaining') + "</th>") +
        '<th class="c-acts"></th></tr></thead><tbody>' +
        records.map(function (item) {
          return '<tr><td class="c-ip mono">' + esc(item.ip) +
            '<button type="button" class="copy-btn" data-act="copy-ip" data-ip="' + esc(item.ip) +
            ("\" title=\"" + t('common.copyIp') + "\">" + t('common.copy') + "</button></td>") +
            banTimeCells(item) +
            '<td class="c-acts"><div class="cell-actions">' +
            '<button class="btn sm danger" data-act="unban" ' +
            'data-name="' + esc(jailName) + '" data-ip="' + esc(item.ip) + ("\">" + t('common.unban') + "</button>") +
            '</div></td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    html += '</div>';

    var files = st.fileList || [];
    html += ("<div class=\"card\"><h3>" + t('ban.monitorTitle') + "</h3><dl class=\"kv\">") +
      kv(t('ban.currentFailed'), t('unit.times', { n: String(st.currentlyFailed || 0) })) +
      kv(t('ban.totalFailed'), t('unit.times', { n: String(st.totalFailed || 0) })) +
      kv(t('ban.totalBanned'), t('unit.times', { n: String(st.totalBanned || 0) })) +
      kv(t('ban.monitorFiles'), monitorFilesHtml(files)) +
      '</dl></div>';
    return html;
  }

  // 汇总视图里勾选的 IP；数据刷新后要剔除已经不存在的条目
  function syncBanSelection() {
    var data = state.bans.all;
    var entries = (data && data.entries) || [];
    var selected = state.bans.selected;
    var alive = {};
    entries.forEach(function (item) { alive[item.ip] = true; });
    Object.keys(selected).forEach(function (ip) {
      if (!alive[ip]) delete selected[ip];
    });
    return selected;
  }

  function selectedIps() {
    return Object.keys(state.bans.selected);
  }

  // 汇总视图里当前可见（搜索过滤后）的条目，用于「全选」与批量解封
  function filteredBanRecords() {
    var data = state.bans.all;
    var entries = (data && data.entries) || [];
    return sortBanRecords(entries.filter(function (item) {
      return banSearchHit(item.ip + ' ' + (item.jails || []).join(' '));
    }), state.bans.sort);
  }

  // 所有运行中 Jail 的封禁 IP 汇总：同一个 IP 命中多个 Jail 只显示一行
  function renderBanSummary(data) {
    if (!data) return t('ban.allEmptyInline');

    var entries = data.entries || [];
    var selected = syncBanSelection();
    var picked = selectedIps();
    var records = filteredBanRecords();
    var allPicked = records.length > 0 && records.every(function (item) {
      return !!selected[item.ip];
    });

    // 搜索 / 条数 / 排序已经并进页面顶部那条工具栏
    var html = '';
    if (picked.length) {
      html += '<div class="toolbar">' +
        t('ban.selectedInline', { n: picked.length }) +
        ("<button class=\"btn danger\" data-act=\"unban-selected\">" + t('ban.unbanSelected') + "</button>") +
        ("<button class=\"btn\" data-act=\"clear-selected\">" + t('ban.clearSelection') + "</button>") +
        '</div>';
    }

    html += ('<div class="card"><h3>' + t('ban.allTitle', { shown: records.length, total: entries.length })) + "</h3>";
    if (!entries.length) {
      html += '<div class="empty">' + (data.running
        ? t('ban.allEmptyDisabled')
        : t('ban.allEmptyStopped')) + '</div>';
    } else if (!records.length) {
      html += t('ban.noMatchInline', { q: esc(state.bans.search) });
    } else {
      html += '<div class="table-wrap"><table class="fixed ban-table wide"><thead><tr>' +
        '<th class="row-check"><input type="checkbox" id="banSelectAll" data-act="select-all"' +
        (allPicked ? ' checked' : '') + ' aria-label="' + t('ban.selectAll') + '"></th>' +
        '<th class="c-ip">' + t('ban.colIp') + '</th>' +
        ("<th class=\"c-jails\">" + t('ban.colJail') + "</th>") +
        ("<th class=\"c-time\">" + t('ban.colBannedAt') + "</th>") +
        ("<th class=\"c-time\">" + t('ban.colExpires') + "</th>") +
        ("<th class=\"c-time\">" + t('ban.colRemaining') + "</th>") +
        '<th class="c-acts"></th></tr></thead><tbody>' +
        records.map(function (item) {
          var jails = item.jails || [];
          var on = !!selected[item.ip];
          return '<tr' + (on ? ' class="sel"' : '') + '>' +
            '<td class="row-check"><input type="checkbox" data-act="select-ip" data-ip="' +
            esc(item.ip) + '" data-jails="' + esc(jails.join(',')) + '"' +
            (on ? ' checked' : '') + t('ban.selectIpAriaPrefixFull') + esc(item.ip) + '"></td>' +
            '<td class="c-ip mono">' + esc(item.ip) +
            '<button type="button" class="copy-btn" data-act="copy-ip" data-ip="' + esc(item.ip) +
            ("\" title=\"" + t('common.copyIp') + "\">" + t('common.copy') + "</button></td>") +
            '<td class="c-jails">' + jails.map(function (jail) {
              return '<span class="badge muted">' + esc(jail) + '</span>';
            }).join(' ') + '</td>' +
            banTimeCells(item) +
            '<td class="c-acts"><div class="cell-actions"><button class="btn sm danger" data-act="unban-multi" ' +
            'data-ip="' + esc(item.ip) + '" data-jails="' + esc(jails.join(',')) + ("\">" + t('common.unban') + "</button>") +
            '</div></td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    html += '</div>';

    var jails = data.jails || [];
    if (jails.length) {
      html += ("<div class=\"card\"><h3>" + t('ban.perJailTitle') + "</h3><dl class=\"kv\">") +
        jails.map(function (item) {
          return kv(item.name, item.ok
            ? t('unit.count', { n: String(item.count) })
            : ("<span class=\"badge warn\">" + t('err.loadFailed') + "</span> <span class=\"hint\">") +
              esc(item.error || '') + '</span>');
        }).join('') +
        ("</dl><div class=\"card-note\">" + t('ban.perJailHelp') + "</div></div>");
    }
    return html;
  }

  function renderBans() {
    var host = $('#view');
    var active = state.jails.filter(function (j) { return j.active; });
    var all = state.bans.jail === BAN_ALL;
    // 这一页头部原本有一个与顶栏重复的「刷新」，去掉之后整行就空了。
    // 页面标题由顶栏统一呈现，空着的 .view-head 只会白占 32px 一行高度，
    // 所以整块不再输出。
    var html = '';

    if (!active.length && !all) {
      host.innerHTML = html + '<div class="card"><div class="empty">' +
        (t('ban.noRunningJail') + "</div></div>");
      return;
    }
    // 切到具体 Jail 时汇总视图的勾选不再有意义
    if (!all) state.bans.selected = {};

    // 整页只有一条工具栏，从左到右：Jail 选择器 → 手动封禁 → 列表的搜索 / 条数 / 排序
    // → 解封全部。原来拆成上下两条时，搜索框与排序方向在第二行、封禁操作在第一行，
    // 翻页要上下扫两遍；合成一条后所有动作一次看全。
    // 「解封全部」是这一页唯一的破坏性操作，推到最右并用淡红描边分开。
    var banTarget = all ? (active.length ? active[0].name : '') : state.bans.jail;
    var counts = banCounts();
    html += '<div class="toolbar ban-bar">' +
      '<div class="ban-main">' +
      '<select id="banJail" class="ban-jail">' +
      option(BAN_ALL, t('ban.allJailsOption'), state.bans.jail) +
      active.map(function (j) { return option(j.name, j.name, state.bans.jail); }).join('') +
      '</select>' +
      ("<input type=\"text\" id=\"banIp\" class=\"ban-ip\" placeholder=\"" + t('ban.manualPlaceholder') + "\">") +
      '<button class="btn primary" data-act="ban" data-name="' + esc(banTarget) + ("\">" + t('common.ban') + "</button>") +
      '</div>' +
      '<div class="spacer"></div>' +
      // 列表侧三个控件与「解封全部」在同一个右对齐组里：
      // 一行放不下时它们整组换到第二行，第一行只留封禁操作，不会排得七零八落。
      '<div class="ban-tools">' +
      banListToolsHtml(counts.total, counts.shown) +
      (all
        ? ("<button class=\"btn unban-all\" data-act=\"unban-all-jails\">" + t('ban.unbanAllJails') + "</button>")
        : '<button class="btn unban-all" data-act="unban-all" data-name="' + esc(state.bans.jail) + ("\">" + t('ban.unbanAll') + "</button>")) +
      '</div>' +
      '</div>';

    html += all ? renderBanSummary(state.bans.all) : renderBanList(state.bans.status);
    host.innerHTML = html;
  }

  /* ---------------------------------------------------------- 过滤器 */

  function renderFilters() {
    var host = $('#view');
    var sel = state.filterSel;
    var html = '<div class="view-head"><div class="spacer"></div>' +
      ("<button class=\"btn primary\" data-act=\"filter-new\">+ " + t('filter.newTitle') + "</button>") +
      (state.filterTemplates.length
        ? ("<button class=\"btn\" data-act=\"filter-template\">" + t('filter.fromTemplate') + "</button>")
        : '') +
      '</div>';

    html += '<div class="grid cols-2" style="align-items:start">';

    var opts = state.filterOpts;
    var all = state.filters || [];
    var counts = {
      enabled: all.filter(function (item) { return item.enabled; }).length,
      disabled: all.filter(function (item) { return !item.enabled; }).length,
      all: all.length
    };
    // 「已启用」= 至少被一个已启用的 Jail 引用（与 fail2ban 的 filter 默认规则一致）
    var listed = all.filter(function (item) {
      if (opts.status === 'enabled') return !!item.enabled;
      if (opts.status === 'disabled') return !item.enabled;
      return true;
    });

    html += t('filter.listInline', { n: listed.length }) +
      ("<div class=\"segmented\" id=\"filterStatus\" role=\"group\" aria-label=\"" + t('filter.filterByStatus') + "\">") +
      [['enabled', t('jail.scopeEnabled')], ['disabled', t('notify.pollDisabled')], ['all', t('jail.scopeAll')]].map(function (pair) {
        var value = pair[0];
        var on = opts.status === value;
        return '<button type="button" class="' + (on ? 'active' : '') + '"' +
          ' data-act="filter-status" data-status="' + value + '"' +
          ' aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(pair[1]) +
          '<span class="seg-count">' + counts[value] + '</span></button>';
      }).join('') +
      '</div>' +
      ("<input type=\"text\" id=\"filterSearch\" placeholder=\"" + t('filter.searchPlaceholder') + "\" value=\"") +
      esc(opts.search) + '" style="margin-bottom:10px">' +
      '<div style="max-height:52vh;overflow:auto">';
    if (!listed.length) {
      html += '<div class="empty">' + (opts.status === 'all'
        ? t('filter.noneAtAll')
        : t('filter.noneInScopeText', { n: counts.all })) + '</div>';
    } else {
      html += '<table><tbody id="filterList">';
      listed.forEach(function (item) {
        var active = item.name === sel;
        var owners = item.usedBy || [];
        // 选中态用类而不是内联样式：内联里的 var(--accent-soft) 让那个变量
        // 在样式表里查不到引用，改主题时没人知道它还在生效。
        html += '<tr class="filter-pick' + (active ? ' on' : '') + '" data-act="filter-edit" ' +
          'data-name="' + esc(item.name) + '" ' +
          'data-search="' + esc(item.name.toLowerCase()) + '">' +
          '<td><strong>' + esc(item.name) + '</strong>' +
          (item.custom ? t('filter.badgeCustom') : '') +
          (!item.preset ? t('filter.badgeCustomOnly') : '') +
          (item.enabled
            ? t('jail.badgeEnabled')
            : t('filter.badgeDisabled')) +
          (owners.length ? t('filter.usedByInline', { owners: esc(owners.join(t('common.dunhao'))) }) : '') +
          '</td></tr>';
      });
      html += '</tbody></table>';
    }
    html += '</div></div>';

    html += '<div class="card"><h3>' + (sel ? t('filter.editTitle', { name: esc(sel) }) : t('filter.detailTitle')) + '</h3>';
    if (!sel) {
      html += t('filter.pickOneInline');
    } else if (!state.filterData) {
      html += t('fnk.loadingInline');
    } else {
      var d = state.filterData;
      html += t('filter.failregexLabelField') +
        '<textarea id="filterFailregex" spellcheck="false">' + esc((d.failregex || []).join('\n')) + '</textarea></div>' +
        t('filter.ignoreregexLabelField') +
        '<textarea id="filterIgnoreregex" spellcheck="false">' + esc((d.ignoreregex || []).join('\n')) + '</textarea></div>' +
        '<div class="toolbar" style="margin-bottom:0">' +
        '<button class="btn primary" data-act="filter-save" data-name="' + esc(sel) + ("\">" + t('common.save') + "</button>") +
        (d.custom
          ? '<button class="btn danger" data-act="filter-delete" data-name="' + esc(sel) + ("\">" + t('filter.deleteCustom') + "</button>")
          : ("<span class=\"hint\">" + t('filter.onlyBasePrefix') + " ") + esc(sel) + '.local</span>') +
        '</div>' +
        t('filter.writePathInline', { path: esc(d.localPath || t('common.notCreated')) }) +
        ("<details class=\"raw\"><summary>" + t('filter.baseReadonly') + "</summary><pre>") +
        esc(d.baseContent || t('common.none')) + '</pre></details>' +
        ("<details class=\"raw\"><summary>" + t('filter.customCurrent') + "</summary><pre>") +
        esc(d.localContent || t('common.none')) + '</pre></details>';
    }
    html += '</div></div>';

    host.innerHTML = html;
    applyFilterSearch();
  }

  // 关键字过滤是纯前端的行级隐藏：整块重绘后要按当前关键字重新执行一次
  function applyFilterSearch() {
    var needle = (state.filterOpts.search || '').toLowerCase();
    Array.prototype.forEach.call(document.querySelectorAll('#filterList tr'), function (row) {
      var hit = !needle || (row.dataset.search || '').indexOf(needle) >= 0;
      row.style.display = hit ? '' : 'none';
    });
  }

  function openFilter(name) {
    state.filterSel = name;
    state.filterData = null;
    renderFilters();
    api('filters/' + encodeURIComponent(name)).then(function (data) {
      state.filterData = data;
      if (state.view === 'filters' && state.filterSel === name) renderFilters();
    }).catch(function (err) {
      toast(localizeErr(err, 'err.loadFailed', { detail: err && err.message }), 'err');
    });
  }

  /* --------------------------------------------------- 过滤器模板 */

  function filterTemplateGroups() {
    var groups = [];
    (state.filterTemplates || []).forEach(function (item) {
      var group = null;
      for (var i = 0; i < groups.length; i++) {
        if (groups[i].name === item.category) { group = groups[i]; break; }
      }
      if (!group) { group = { name: item.category, items: [] }; groups.push(group); }
      group.items.push(item);
    });
    return groups;
  }

  function filterTemplateById(id) {
    var list = state.filterTemplates || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  function filterTemplateInfoHtml(tpl) {
    var html = '<dl class="kv">' +
      kv(t('filter.tplPurpose'), esc(tSrc(tpl.desc) || '—')) +
      kv(t('filter.tplLogpath'), '<span class="mono">' + esc(tpl.logpath || '—') + '</span>') +
      (tpl.port ? kv(t('filter.tplPort'), '<span class="mono">' + esc(tpl.port) + '</span>') : '') +
      '</dl>';
    if (tpl.sample) {
      html += ("<details class=\"raw\" open><summary>" + t('filter.tplSample') + "</summary><pre>") +
        esc(tpl.sample) + '</pre></details>';
    }
    if (tpl.note) {
      html += '<div class="field" style="margin:10px 0 0"><div class="merged-hint">' +
        esc(tSrc(tpl.note)) + '</div></div>';
    }
    return html;
  }

  var BLANK_FILTER_HINT = '<dl class="kv">' +
    kv(t('filter.tplOrigin'), t('filter.tplOriginBlank')) +
    kv(t('filter.tplSyntax'), t('filter.tplAnchor')) +
    '</dl>' +
    '<div class="field" style="margin:10px 0 0"><div class="help">' +
    t('filter.tplHostNote') +
    t('filter.tplRegexNote') +
    t('filter.tplRegexCmd') +
    '</div></div>';

  function applyFilterTemplate(id) {
    var info = $('#ftInfo');
    var name = $('#ftName');
    var failregex = $('#ftFailregex');
    var ignoreregex = $('#ftIgnoreregex');

    if (!id) {
      if (info) info.innerHTML = BLANK_FILTER_HINT;
      if (name) name.value = '';
      if (failregex) failregex.value = '';
      if (ignoreregex) ignoreregex.value = '';
      updateFilterTemplateWarn();
      return;
    }

    var tpl = filterTemplateById(id);
    if (!tpl) return;
    if (info) info.innerHTML = filterTemplateInfoHtml(tpl);
    if (name) name.value = tpl.name || '';
    if (failregex) failregex.value = (tpl.failregex || []).join('\n');
    if (ignoreregex) ignoreregex.value = (tpl.ignoreregex || []).join('\n');
    updateFilterTemplateWarn();
  }

  function updateFilterTemplateWarn() {
    var box = $('#ftWarn');
    if (!box) return;
    var name = ($('#ftName') || {}).value.trim();
    box.innerHTML = '';
    if (!name) return;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
      box.innerHTML = t('filter.nameRuleInline');
      return;
    }
    var exists = false;
    (state.filters || []).forEach(function (item) { if (item.name === name) exists = true; });
    if (exists) {
      box.innerHTML = t('filter.nameTakenInline');
    }
  }

  // templateId 传 '' 表示空白新建；传 null / undefined 表示选中第一个模板
  function openFilterCreateDrawer(templateId) {
    var groups = filterTemplateGroups();
    var firstId = groups.length ? groups[0].items[0].id : '';
    var initial = (templateId === null || templateId === undefined) ? firstId : templateId;
    var dir = (state.meta && state.meta.paths && state.meta.paths.filterD) || '/etc/fail2ban/filter.d';

    var body = ("<div class=\"field\"><label>" + t('filter.tplOrigin') + "</label><select id=\"ftTemplate\">") +
      ("<option value=\"\">" + t('filter.blankOption') + "</option>") +
      groups.map(function (group) {
        return '<optgroup label="' + esc(tSrc(group.name)) + '">' +
          group.items.map(function (item) {
            return '<option value="' + esc(item.id) + '">' + esc(tSrc(item.label)) + '</option>';
          }).join('') +
          '</optgroup>';
      }).join('') + '</select>' +
      ("<div class=\"help\">" + t('filter.blankHelp') + "</div></div>") +
      '<div id="ftInfo"></div>' +
      ("<div class=\"section-title\">" + t('filter.defTitle') + "</div>") +
      ("<div class=\"field\"><label>" + t('filter.nameLabel') + "</label>") +
      ("<input type=\"text\" id=\"ftName\" spellcheck=\"false\" placeholder=\"" + t('filter.namePlaceholder') + "\">") +
      ("<div class=\"help\">" + t('filter.saveHint') + "</div>") +
      '<div id="ftWarn"></div></div>' +
      t('filter.failregexLabelMustField') +
      '<textarea id="ftFailregex" spellcheck="false"></textarea></div>' +
      t('filter.ignoreregexLabelField') +
      '<textarea id="ftIgnoreregex" spellcheck="false" style="min-height:70px"></textarea></div>' +
      ("<div class=\"help\">" + t('filter.createHint')) +
      (dir ? ("<br>" + t('filter.actualPathPrefix') + "<span class=\"mono\">") + esc(dir) + '</span>' : '') + '</div>';

    var foot = '<div class="spacer"></div>' +
      ("<button class=\"btn\" data-act=\"drawer-close\">" + t('common.cancel') + "</button>") +
      ("<button class=\"btn primary\" data-act=\"filter-create\">" + t('filter.createBtn') + "</button>");

    openDrawer(t('filter.newTitle'), body, foot);

    var select = $('#ftTemplate');
    if (select) select.value = initial;
    applyFilterTemplate(initial);

    var nameInput = $('#ftName');
    if (nameInput) {
      nameInput.addEventListener('input', updateFilterTemplateWarn);
      nameInput.focus();
    }
  }

  /* ------------------------------------------------------------ 备份 */

  var BACKUP_INTERVALS = [1, 3, 6, 12, 24, 72, 168];

  function backupSettingsFromForm() {
    var settings = JSON.parse(JSON.stringify(state.backup.settings));
    var directory = $('#bkDirectory');
    var interval = $('#bkInterval');
    var keep = $('#bkKeep');
    if (directory) settings.directory = directory.value.trim();
    if (interval) settings.intervalHours = parseInt(interval.value, 10) || 24;
    if (keep) settings.keep = parseInt(keep.value, 10) || 10;
    return settings;
  }

  // 备份清单一次露 5 行，与 style.css 里 .bscroll 的 246px（36 + 5×42）对应。
  var BACKUP_ROWS = 5;

  /* 维护分区：导出 / 自动备份 / 备份文件，三张卡片竖排。
     结构照维护页的通行做法：每张卡一副标题 + 说明 + 动作，
     动作放卡片里而不是塞进标题行，标题行只留右侧的单个主按钮。 */
  function renderBackupCard() {
    var data = state.backup;
    if (!data) return '<div class="card">' + t('fnk.loadingInline') + '</div>';
    var settings = data.settings;
    var status = settings.lastStatus;

    // ① 导出
    var html = '<div class="card">' + cardHead(t('maint.exportTitle')) +
      '<p class="dim card-desc">' + esc(t('maint.exportDesc')) + '</p>' +
      '<div class="card-acts top">' +
      '<button class="btn" data-act="backup-export">' + t('maint.exportDownload') + '</button>' +
      '<button class="btn" data-act="backup-run">' + t('maint.exportToDir') + '</button>' +
      '</div>' +
      '<div class="card-hint">' + esc(t('maint.exportHint')) + '</div>' +
      '<div class="card-note">' + esc(t('maint.exportScope')) + '</div>' +
      '<div class="sep"></div>' +
      '<dl class="kv">' +
      kv(t('maint.dirLabel'), '<span class="mono">' + esc(data.directory || '—') + '</span>') +
      kv(t('maint.defaultDir'), '<span class="mono">' + esc(data.defaultDirectory || '—') + '</span>') +
      '</dl></div>';

    // ② 自动备份
    html += '<div class="card">' + cardHead(t('set.backupTitle')) +
      '<p class="dim card-desc">' + esc(t('set.backupEnableHelp')) + '</p>' +
      '<div class="swrow">' +
      '<div class="swtext"><div class="swname">' + esc(t('set.backupEnable')) + '</div>' +
      '<div class="hint">' + esc(t('maint.autoDesc')) + '</div></div>' +
      switchToggle('data-toggle-backup', 'enabled', settings.enabled, t('set.backupEnable')) +
      '</div>' +
      '<div class="form-grid">' +
      '<div class="field"><label>' + t('set.backupInterval') + '</label><select id="bkInterval">' +
      BACKUP_INTERVALS.map(function (hours) {
        return option(hours, hours < 24 ? t('unit.hours', { n: hours })
          : t('unit.days', { n: hours / 24 }), settings.intervalHours);
      }).join('') + '</select></div>' +
      '<div class="field"><label>' + t('set.backupKeep') + '</label>' +
      '<input type="number" id="bkKeep" min="1" max="200" value="' + esc(settings.keep) + '">' +
      '<div class="hint">' + t('set.backupKeepHelp') + '</div></div>' +
      '</div>' +
      '<div class="field"><label>' + t('set.backupDir') + '</label>' +
      '<input type="text" id="bkDirectory" list="bkLocations" value="' +
      esc(data.directory || '') + '" placeholder="' + esc(t('set.backupDirPlaceholder')) + '">' +
      '<datalist id="bkLocations">' +
      (data.locations || []).map(function (item) {
        // 后端给 kind + 路径变量，标签在本地按语言拼，英文界面才不会出现中文
        var label = item.label;
        if (item.kind === 'default') {
          label = t('set.backupLocDefault', { path: item.defaultDir || '' });
        } else if (item.kind === 'volume') {
          label = t('set.backupLocVolume', { volume: item.volume || item.path });
        } else if (item.kind === 'share') {
          label = t('set.backupLocShare', { name: item.name || '', volume: item.volume || '' });
        }
        return '<option value="' + esc(item.path) + '">' + esc(tSrc(label)) + '</option>';
      }).join('') + '</datalist>' +
      '<div class="hint">' + t('set.backupDirHelp') + '</div></div>' +
      '<div class="swrow last">' +
      '<div class="swtext"><div class="swname">' + esc(t('set.backupIncludeNotif')) + '</div>' +
      '<div class="hint">' + esc(t('set.backupIncludeNotifHelp')) + '</div></div>' +
      switchToggle('data-toggle-backup', 'includeNotifications', settings.includeNotifications,
        t('set.backupIncludeNotif')) +
      '</div>' +
      '<div class="sep"></div>' +
      '<dl class="kv">' +
      kv(t('maint.lastSuccess'), status && status.ok
        ? '<span class="mono">' + esc(fmtTime(status.time)) + '</span>'
        : '<span class="faint">' + t('maint.none') + '</span>') +
      kv(t('maint.lastError'), status && !status.ok
        ? '<span style="color:var(--danger)">' + esc(localizeStatusMessage(status)) + '</span>'
        : '<span class="faint">' + t('maint.none') + '</span>') +
      '</dl>' +
      '<div class="card-acts">' +
      '<button class="btn primary" data-act="backup-save">' + t('common.saveSettings') + '</button>' +
      '<button class="btn" data-act="backup-run">' + t('set.backupNow') + '</button>' +
      '</div></div>';

    // ③ 备份文件：三列（创建时间 / 大小 / 恢复·删除），表头右侧挂条数。
    // 清单一次露 BACKUP_ROWS 行，多的在列表内滚动（与 .bscroll 的 246px 对应）。
    // 文件名只是归档命名规则，用户关心的是「什么时候备的」，所以把时间戳
    // 拆出来单独成列并按时间倒序，最新的那份永远在第一行。
    var backups = (data.backups || []).slice().sort(function (a, b) {
      return (Number(b.mtime) || 0) - (Number(a.mtime) || 0);
    });
    html += '<div class="card">' + cardHead(t('set.backupFiles'),
      '<span class="chip">' + backups.length + '</span>');
    if (!backups.length) {
      html += '<div class="faint">' + t('set.backupEmpty') + '</div>';
    } else {
      html += '<div class="bscroll"><div class="table-wrap"><table class="ttable tbackup">' +
        '<thead><tr>' +
        '<th>' + t('set.backupCreatedAt') + '</th>' +
        '<th class="num">' + t('common.size') + '</th>' +
        '<th class="acts-col"></th>' +
        '</tr></thead><tbody>';
      backups.forEach(function (item) {
        html += '<tr>' +
          '<td class="bcname"><div class="mono ellipsis bname" title="' + esc(item.name) + '">' +
          esc(backupLabel(item.name)) + '</div></td>' +
          '<td class="num mono">' + esc(fmtSize(item.size)) + '</td>' +
          '<td class="acts-col"><div class="acts">' +
          '<button class="btn sm" data-act="backup-restore" data-name="' +
          esc(item.name) + '">' + t('set.backupRestore') + '</button>' +
          '<button class="btn sm danger" data-act="backup-delete" data-name="' +
          esc(item.name) + '">' + t('common.delete') + '</button>' +
          '</div></td></tr>';
      });
      html += '</tbody></table></div></div>';
      // 列表只露 5 行，超出时明说「可以滚」—— 否则用户以为备份就这几份
      if (backups.length > BACKUP_ROWS) {
        html += '<div class="card-note">' + t('set.backupScrollHint', { n: backups.length }) + '</div>';
      }
    }
    html += '</div>';
    return html;
  }

  /* 备份文件名是 fn-fail2ban-auto-20261108-191750.tar.gz，直接显示一列
     长得几乎一样的字符串认不出哪条最新。把时间戳抽出来单独排版。 */
  function backupLabel(name) {
    var match = /(\d{8})-(\d{6})/.exec(String(name || ''));
    if (!match) return name;
    var d = match[1];
    var t6 = match[2];
    return d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8) + ' ' +
      t6.slice(0, 2) + ':' + t6.slice(2, 4) + ':' + t6.slice(4, 6);
  }

  /* ------------------------------------------------------ 白名单编辑 */

  // ignoreip 在 fail2ban 里是空格分隔的一整串，界面上拆成「输入框 + 已添加 Chip 列表」。
  // 提交时重新拼回空格分隔字符串，格式与后端既有契约完全一致。
  function splitIgnoreIp(value) {
    return String(value || '').split(/[\s,]+/).filter(function (item) { return item; });
  }

  function ignoreIpState() {
    if (!state.settings) return [];
    if (!Array.isArray(state.ignoreIpDraft)) {
      state.ignoreIpDraft = splitIgnoreIp(state.settings.values.ignoreip);
    }
    return state.ignoreIpDraft;
  }

  // ignoreip 字段在全局设置里要换成自定义控件，其它字段仍走 fieldHtml
  function ignoreIpFieldHtml() {
    return ("<div class=\"field\"><label>" + t('set.ignoreipLabel') + "</label>") +
      // 先输入、后列表：新条目就是从上面这一行加进去的，
      // 输入框贴着急要操作的列表，比先看一长串再找到底部的输入框顺手。
      '<div class="row" data-chip-add>' +
      ("<input type=\"text\" id=\"ignoreIpInput\" placeholder=\"" + t('set.ignoreipPlaceholder') + "\">") +
      ("<button type=\"button\" class=\"btn\" data-act=\"ignoreip-add\">" + t('common.add') + "</button>") +
      '</div>' +
      '<div id="ignoreIpWrap">' + ignoreIpChipsHtml(ignoreIpState()) + '</div>' +
      ("<div class=\"help\">" + t('set.ignoreipHelp1')) +
      t('set.ignoreipHelp2') +
      (t('set.ignoreipHelp3') + "</div></div>");
  }

  function addIgnoreIpFromInput() {
    var ipInput = $('#ignoreIpInput');
    var raw = ipInput ? ipInput.value : '';
    if (!splitIgnoreIp(raw).length) { toast(t('err.fillIpOrCidr'), 'warn'); return; }
    var added = addIgnoreIp(raw);
    if (ipInput) { ipInput.value = ''; ipInput.focus(); }
    renderIgnoreIpList();
    if (!added) toast(t('err.dupIgnoreIp'), 'warn', 'quiet');
  }

  function renderIgnoreIpList() {
    var items = ignoreIpState();
    var host = $('#ignoreIpWrap');
    if (!host) return;
    host.innerHTML = ignoreIpChipsHtml(items);
  }

  // 保存行内编辑：新值先按与「添加」同一套规则拆分校验，再替换掉原位置。
  // 改成与另一条重复时拒绝而不是静默丢弃 —— 用户以为自己改成功了。
  function saveIgnoreIpEdit() {
    var input = $('#ignoreIpEdit');
    var index = state.ignoreIpEdit;
    var items = ignoreIpState();
    if (!input || index === null || index < 0 || index >= items.length) {
      state.ignoreIpEdit = null;
      renderIgnoreIpList();
      return;
    }
    var parsed = splitIgnoreIp(input.value);
    if (!parsed.length) { toast(t('err.fillIpOrCidr'), 'warn'); return; }
    if (parsed.length > 1) {
      // 一行只放一个地址：多填了就拒绝，避免把一行变成多行却不自知
      toast(t('err.fillIpOrCidr'), 'warn');
      return;
    }
    var next = parsed[0];
    var dup = items.some(function (item, i) { return i !== index && item === next; });
    if (dup) { toast(t('err.dupIgnoreIp'), 'warn', 'quiet'); return; }
    items[index] = next;
    state.ignoreIpEdit = null;
    renderIgnoreIpList();
  }

  // 白名单逐行列出：左侧地址、右侧「编辑 / 删除」，行与行之间一条细线。
  // 原先是一颗颗胶囊，多个地址时颜色块堆在一起，既看不出边界也扫不了顺序。
  // 正在编辑的那一行换成输入框 + 保存/取消，其余行保持只读 ——
  // 行内编辑比弹窗轻，改一个地址不用离开当前视线。
  function ignoreIpChipsHtml(items) {
    if (!items.length) {
      return t('set.ignoreipEmptyInline');
    }
    var editing = state.ignoreIpEdit;
    return '<div class="ip-list" id="ignoreIpList">' +
      items.map(function (value, index) {
        if (editing === index) {
          return '<div class="ip-row ip-row-edit">' +
            '<input type="text" class="ip-edit" id="ignoreIpEdit" data-index="' + index +
            '" value="' + esc(value) + '">' +
            '<button type="button" class="btn sm primary" data-act="ignoreip-save" data-index="' +
            index + '">' + t('common.save') + '</button>' +
            '<button type="button" class="btn sm" data-act="ignoreip-cancel">' +
            t('common.cancel') + '</button>' +
            '</div>';
        }
        return '<div class="ip-row">' +
          '<span class="ip-addr mono">' + esc(value) + '</span>' +
          '<button type="button" class="btn sm" data-act="ignoreip-edit" data-index="' +
          index + '" title="' + t('common.edit') + '">' + t('common.edit') + '</button>' +
          '<button type="button" class="btn sm danger" data-act="ignoreip-remove" data-index="' +
          index + '" title="' + t('common.delete') + '">' + t('common.delete') + '</button>' +
          '</div>';
      }).join('') + '</div>';
  }

  function addIgnoreIp(raw) {
    var added = 0;
    splitIgnoreIp(raw).forEach(function (value) {
      var list = ignoreIpState();
      if (list.indexOf(value) >= 0) return;
      list.push(value);
      added++;
    });
    return added;
  }

  /* -------------------------------------------------------- 全局设置 */

  /* ------------------------------------------------------- 设置页 */

  // 每个分区只拉自己需要的接口：进「关于」不必把通知渠道也读一遍。
  // 已缓存的数据不再重复请求，切分区是瞬时的。
  function loadSettingsTab(tab) {
    var tasks = [];
    // policy 与 about 都要读「全局设置」，缺了才拉，已缓存就直接用
    function needSettings() {
      if (state.settings) return;
      tasks.push(api('settings').then(function (d) {
        state.settings = d;
        // 服务端数据变了：白名单草稿要以返回值为准重新拆分
        state.ignoreIpDraft = splitIgnoreIp(d.values && d.values.ignoreip);
      }));
    }
    if (tab === 'policy' || tab === 'about') {
      needSettings();
    } else if (tab === 'notify') {
      // 记录单独取一遍：/api/notifications 里那份是「全部 + 60 条」的固定快照，
      // 列表却是按当前筛选（可能是「失败」）取更长的，两者不能混用。
      tasks.push(api('notifications').then(function (d) {
        state.notifications = d;
        // 失败投递的红点跟着这份数据走，重新取到就要重算一次
        paintNotifyDot();
        restartBrowserNotify();
      }), loadDeliveries());
    } else if (tab === 'maint') {
      tasks.push(api('backup').then(function (d) { state.backup = d; }));
    } else if (tab === 'storage') {
      tasks.push(api('storage').then(function (d) { state.storage = d; }));
    } else if (tab === 'update') {
      // 读缓存（后端未命中时自己会查一次）；不打网络风暴
      tasks.push(api('update').then(function (d) {
        state.update.info = d;
        state.update.lastCheckAt = Date.now();
        state.update.lastFailAt = 0;
        paintUpdateDot();
        paintUpdateBanner();
      }));
      // 顺手取一次「当前版本有没有可回滚的包副本」。这件事只有后端知道
      // （包在 @apphome 的工作区里），而它决定了这张卡片要不要说明
      // 「安装失败时无法自动回滚」—— 不取就只能等真升级过一次才看得见。
      tasks.push(api('update/progress').then(function (st) {
        if (st && typeof st.rollback === 'boolean') state.update.rollback = st.rollback;
      }).catch(function () { /* 拿不到就保持未知，不编造 */ }));
    } else if (tab === 'guide') {
      // 「说明」列的是真实路径与端口：settings 给写入位置，fnknock 给敲门那几张
      needSettings();
      tasks.push(api('fnknock').then(function (d) { state.fnknock = d; }));
      if (!state.overview) {
        tasks.push(api('service').then(function (info) {
          state.overview = { fail2ban: info, jails: [], summary: {}, system: {} };
        }));
      }
    }
    return tasks;
  }

  // 重绘前把两处滚动位置抄下来：整数滚动条（页面本身）与卡片内的滚动盒
  // （投递记录只露 5 条，翻到下面再被弹回顶端就很难用）。
  function capturePanelScroll() {
    var box = $('#view .nlog');
    // 换筛选后列表里是另一批记录，沿用旧位置会停在毫无意义的地方 ——
    // 标记一下，这一次重绘后回到顶端。
    var top = (box && !state.deliv.resetScroll) ? box.scrollTop : 0;
    state.deliv.resetScroll = false;
    return {
      top: top,
      page: contentScroller() ? contentScroller().scrollTop : 0
    };
  }

  // 整页滚动发生在 .content 上（不是窗口本身），所以位置要从它读、
  // 也要写回它。窗口滚动相关的 API 在这套布局里恒为 0。
  function contentScroller() {
    return document.querySelector('.content');
  }

  function restorePanelScroll(saved) {
    if (!saved) return;
    // 先按新内容定高度，再补滚动位置 —— 顺序反了 scrollTop 会被夹到旧的上限
    fitDeliveries();
    watchDeliveryFit();
    var box = $('#view .nlog');
    if (box && saved.top) box.scrollTop = saved.top;
    var sc = contentScroller();
    if (saved.page && sc) sc.scrollTop = saved.page;
  }

  // 一次只展开一个分区，用顶部标签条切换。
  function renderSettings() {
    var host = $('#view');
    // 重绘会把整块 DOM 换掉，滚动位置随之丢失。通知分区的投递记录是一个
    // 「只露 5 条」的滚动盒，翻到下面几条时被任何一次重绘弹回顶端都很难用，
    // 所以按分区把 scrollTop 记下来、画完再放回去。
    var keepScroll = capturePanelScroll();
    var html = settingsWorkbarHtml();
    html += '<div id="setPanel">' + settingsTabHtml(state.setTab) + '</div>';
    host.innerHTML = html;
    restorePanelScroll(keepScroll);
    paintUpdateDot();
    paintNotifyDot();
    paintUpdateBanner();
  }

  function settingsWorkbarHtml() {
    var html = '<div class="workbar" id="setWorkbar" role="tablist">';
    SET_TABS.forEach(function (id) {
      var on = state.setTab === id;
      html += '<button type="button" role="tab" data-set-tab="' + esc(id) + '"' +
        ' aria-selected="' + (on ? 'true' : 'false') + '"' +
        (on ? ' class="on"' : '') + '>' + esc(setTabLabel(id)) +
        (id === 'notify' ? '<i class="workbar-dot" id="setNotifyDot" hidden></i>' : '') +
        (id === 'update' ? '<i class="workbar-dot" id="setUpdateDot" hidden></i>' : '') +
        '</button>';
    });
    return html + '</div>';
  }

  // 设置页里各分区的调度。数据没到就先给一行占位，不整页白屏。
  function settingsTabHtml(tab) {
    switch (tab) {
      case 'appearance': return renderSetAppearance();
      case 'policy': return renderSetPolicy();
      case 'notify': return renderNotifications(true);
      case 'maint': return renderSetBackup();
      case 'storage': return renderStorage(true);
      case 'update': return renderUpdate(true);
      case 'guide': return renderSetGuide();
      case 'about': return renderSetAbout();
      default: return renderSetPanel();
    }
  }

  /* ------------------------------------------------- 设置页各分区 */

  // 卡片底部动作条：主按钮在最右、危险按钮在最左，只有一个按钮时也靠右。
  // extra 是附加类名，用于个别动作条的特殊排布（如 foot-3）。
  function cardFoot(buttons, extra) {
    return '<div class="card-foot' + (extra ? ' ' + extra : '') +
      '"><div class="spacer"></div>' + (buttons || '') + '</div>';
  }

  // 卡片标题行 + 行内动作（如「立即备份」「新增渠道」）。
  // extra 是附加类名，用于个别卡片头的特殊排布（如 ch-inline / ch-stack）。
  function cardHead(title, actions, extra) {
    return '<div class="card-head' + (extra ? ' ' + extra : '') + '"><h3>' + esc(title) + '</h3>' +
      (actions ? '<div class="spacer"></div>' + actions : '') + '</div>';
  }

  /* 分区内容。分区标题由 .set-sec-title 承担，这里不再输出第二行灰字说明：
     一行「影响面板本身的操作习惯，不改动 fail2ban 配置」这类话既占高度，
     也没有告诉用户具体能改什么，卡片里的字段标签已经说清了。
     hint 参数保留在签名上，避免各调用点逐个改。 */
  function setSection(hint, bodyHtml) {
    return bodyHtml || '';
  }

  function prefsOf() {
    return state.prefs || {};
  }

  function renderSetPanel() {
    var prefs = prefsOf();
    var body = '<div class="card">' + cardHead(t('set.panelTitle')) +
      '<div class="field"><label>' + t('set.logLinesLabel') + '</label>' +
      '<input type="number" id="prefLogLines" min="20" max="5000" value="' +
      esc(prefs.logLines || 400) + '">' +
      '<div class="help">' + t('set.logLinesHelp') + '</div></div>' +
      '<div class="field"><label>' + t('set.autoReloadLabel') + '</label>' +
      '<div class="switch">' +
      switchToggle('data-toggle-pref', 'autoReload', prefs.autoReload, t('set.autoReloadLabel')) +
      '<span class="hint">' + t('set.autoReloadHint') + '</span></div></div>' +
      '<div class="field"><label>' + t('set.confirmDangerLabel') + '</label>' +
      '<div class="switch">' +
      switchToggle('data-toggle-pref', 'confirmDanger', prefs.confirmDanger,
        t('set.confirmDangerLabel')) +
      '<span class="hint">' + t('set.confirmDangerHint') + '</span></div></div>' +
      cardFoot('<button class="btn primary" data-act="prefs-save">' +
        t('common.savePrefs') + '</button>') +
      '</div>';
    return setSection(t('set.panelHint'), body);
  }

  function renderSetAppearance() {
    var prefs = prefsOf();
    var lang = typeof I18N_ !== 'undefined' && I18N_ ? I18N_.currentLang() : 'zh';
    var body = '<div class="card">' + cardHead(t('set.appearanceTitle')) +
      '<div class="field"><label>' + t('set.themeLabel') + '</label><select id="prefTheme">' +
      option('auto', t('common.themeAuto'), prefs.theme) +
      option('dark', t('common.themeDark'), prefs.theme) +
      option('light', t('common.themeLight'), prefs.theme) +
      '</select></div>' +
      '<div class="field"><label>' + t('set.langLabel') + '</label><select id="prefLang">' +
      option('zh', t('common.langZh'), lang) +
      option('en', t('common.langEn'), lang) +
      '</select><div class="help">' + t('set.langHelp') + '</div></div>' +
      '<div class="field"><label>' + t('set.sidebarLabel') + '</label><select id="prefSidebar">' +
      option('auto', t('set.sidebarAuto'), prefs.sidebar) +
      option('expanded', t('set.sidebarExpanded'), prefs.sidebar) +
      option('collapsed', t('set.sidebarCollapsed'), prefs.sidebar) +
      '</select><div class="help">' + t('set.sidebarHelp') + '</div></div>' +
      '<div class="field"><label>' + t('set.densityLabel') + '</label><select id="prefDensity">' +
      option('comfortable', t('set.densityComfort'), prefs.density) +
      option('compact', t('set.densityCompact'), prefs.density) +
      '</select><div class="help">' + t('set.densityHint') + '</div></div>' +
      cardFoot('<button class="btn primary" data-act="prefs-save">' +
        t('common.savePrefs') + '</button>') +
      '</div>';
    return setSection(t('set.appearanceHint'), body);
  }

  function renderSetPolicy() {
    var data = state.settings;
    if (!data) return '<div class="card">' + t('fnk.loadingInline') + '</div>';
    // ignoreip 用「输入框 + Chip 列表」渲染，其余字段照旧
    var globalFields = (state.meta.globalFields || []).map(function (f) {
      if (f.key === 'ignoreip') return ignoreIpFieldHtml();
      return fieldHtml(f, data.values, data.override, data.inherited, {});
    }).join('');
    var body = '<div class="card">' + cardHead(t('set.policyTitle')) +
      '<form id="settingsForm">' + globalFields + '</form>' +
      '<div class="help">' + t('set.defaultsHint') + '</div>' +
      // foot-2：手机端这两颗按钮排成一行均分。默认的折行规则会把主要按钮
      // 独占一整行、把「放弃修改」挤到上面靠右，两个动作用两行高度。
      cardFoot('<button class="btn" data-act="refresh">' + t('set.discard') + '</button>' +
        '<button class="btn primary" data-act="settings-save">' +
        t('common.saveReload') + '</button>', 'foot-2') +
      '</div>';
    return setSection(t('set.policyHint'), body);
  }

  function renderSetBackup() {
    if (!state.backup) return '<div class="card">' + t('fnk.loadingInline') + '</div>';
    return setSection(t('set.backupHint'), renderBackupCard());
  }

  /* 原版应用的作者与项目地址。放在这里而不是写进 manifest ——
     manifest 里的 maintainer 是本应用的维护者，两者不是一回事。
     原版包里 maintainer_url 只是占位符 https://github.com/，没有真实地址，
     所以这一行的链接需要明确来源，不能凭名字去猜一个主页。 */
  var ORIGINAL_AUTHOR_NAME = 'LemonCrab';
  // 原版包里 maintainer_url 只有占位符 https://github.com/，没有真实地址。
  // 拿到确切地址后填在这里；留空则「关于」里只显示名字、不生成链接。
  var ORIGINAL_AUTHOR_URL = '';

  function originalAuthorHtml() {
    if (!ORIGINAL_AUTHOR_URL) return esc(ORIGINAL_AUTHOR_NAME);
    return '<a class="mono" href="' + esc(ORIGINAL_AUTHOR_URL) +
      '" target="_blank" rel="noopener noreferrer">' + esc(ORIGINAL_AUTHOR_NAME) + '</a>';
  }

  function renderSetAbout() {
    var meta = state.meta || {};
    var app = meta.app || {};
    var paths = meta.paths || {};
    var info = (state.overview && state.overview.fail2ban) || {};
    var version = app.version || (state.session && state.session.version) || '—';
    var repo = 'https://github.com/Smi13zZ/fail2ban';
    var body = '<div class="card">' + cardHead(t('set.aboutTitle')) +
      '<p class="dim about-desc">' + esc(t('set.aboutDesc')) + '</p>' +
      '<dl class="kv">' +
      kv(t('set.versionLabel'), '<span class="mono">v' + esc(version) + '</span>') +
      kv(t('set.aboutEngine'), '<span class="mono">' + esc(info.version || '—') + '</span>') +
      kv(t('set.aboutPorts'), '<span class="mono">' + esc(app.port || '—') + '</span>') +
      kv(t('set.aboutRepo'), '<a class="mono" href="' + esc(repo) +
        '" target="_blank" rel="noopener noreferrer">Smi13zZ/fail2ban</a>') +
      // 原作者一行：这个面板是在原版「Fail2ban 防护」基础上重做的界面，
      // 原项目的名字与地址在这里留个出处。地址为空时只显示名字 ——
      // 宁可少一个链接，也不拿一个猜出来的主页凑数。
      kv(t('set.aboutOriginal'), originalAuthorHtml()) +
      kv(t('set.aboutLicense'), 'MIT') +
      '</dl>' +
      '<div class="help">' + esc(t('set.aboutHint')) + '</div>' +
      '</div>';
    return body;
  }

  /* ------------------------------------------------------ 设置 · 说明 */

  // 一条路径行：标签 + 等宽路径 + 复制按钮。路径可能很长（@appdata 下多层目录），
  // 单独占一行而不是挤在 dt/dd 里，窄屏才不会把目录名折成两三段。
  function pathRow(label, value, note) {
    if (!value) return '';
    return '<div class="pathrow">' +
      '<div class="pathrow-k">' + esc(label) +
      (note ? '<span class="pathrow-note">' + esc(note) + '</span>' : '') + '</div>' +
      '<div class="pathrow-v"><span class="mono">' + esc(value) + '</span>' +
      '<button type="button" class="btn sm" data-act="copy-path" data-path="' +
      esc(value) + '">' + t('set.guideCopy') + '</button></div></div>';
  }

  // 一条只读信息行：没有复制按钮，值本身就是一句人话（读取顺序、版本号等）
  function infoRow(label, valueHtml) {
    if (!valueHtml) return '';
    return '<div class="pathrow"><div class="pathrow-k">' + esc(label) + '</div>' +
      '<div class="pathrow-v">' + valueHtml + '</div></div>';
  }

  function guideCard(title, rows, hint) {
    if (!rows) return '';
    return '<div class="card">' + cardHead(title) + rows +
      (hint ? '<div class="help">' + esc(hint) + '</div>' : '') + '</div>';
  }

  // 「说明」分区：把原先散落在「关于」与各页角落的文件位置、端口、接口地址收在一处。
  // 分成三张卡：本面板自己写的、fail2ban 系统自带的（只读）、敲门联动写的。
  // 每张卡的标题就是归属，行内不再重复「这是谁的文件」。
  function renderSetGuide() {
    var meta = state.meta || {};
    var paths = meta.paths || {};
    var settings = state.settings || {};
    var app = meta.app || {};
    var info = (state.overview && state.overview.fail2ban) || {};
    var fnk = (state.fnknock && state.fnknock.detected) || {};
    var fnkGw = (state.fnknock && state.fnknock.gateway) || {};
    // 封禁动作文件的路径挂在 banaction 上，不在 gateway 里：
    // gateway 只描述「网关过滤器 + 联动 Jail」，动作文件是另一件东西。
    var fnkBa = (state.fnknock && state.fnknock.banaction) || {};

    var panelRows =
      infoRow(t('path.panelPort'), '<span class="mono">' +
        esc((app.bind || '0.0.0.0') + ':' + (app.port || '—')) + '</span>') +
      pathRow(t('path.web'), paths.webDir) +
      pathRow(t('path.var'), paths.varDir || paths.dataDir) +
      pathRow(t('path.etc'), paths.etcDir) +
      pathRow(t('path.backup'), paths.backupDir) +
      pathRow(t('path.log'), paths.logFile || info.logFile);

    var systemRows =
      pathRow(t('path.managed'), settings.managedFile) +
      infoRow(t('path.readOrder'), '<span class="mono">' +
        esc((settings.files || []).join('  →  ') || '—') + '</span>') +
      pathRow(t('path.jailConf'), paths.jailConf, t('path.system')) +
      pathRow(t('path.jailLocal'), paths.jailLocal, t('path.system')) +
      pathRow(t('path.jailD'), paths.jailD) +
      pathRow(t('path.filterD'), paths.filterD) +
      pathRow(t('path.actionD'), paths.actionD) +
      infoRow(t('path.socket'), '<span class="mono">' + esc(info.socket || '—') + '</span>') +
      infoRow(t('path.client'), '<span class="mono">' + esc(info.client || '—') + '</span>');

    var fnkRows = fnk.installed || fnk.varDir
      ? pathRow(t('path.fnkBaseUrl'), fnk.baseUrl || '') +
        pathRow(t('path.fnkVar'), fnk.varDir) +
        pathRow(t('path.fnkAction'), fnkBa.actionFile) +
        pathRow(t('path.fnkFilter'), fnkGw.filterPath) +
        pathRow(t('path.fnkJail'), fnkGw.logPath)
      : '<div class="empty">' + esc(t('fnk.notDetectedTitle')) + '</div>';

    // 第三张卡不带尾注：它的标题已经说清归属，再挂一句「把封禁同步过去」是功能说明，
    // 不是位置说明，混在同一张卡里会让人以为那句话在讲路径。
    return setSection(t('set.guideHint'),
      guideCard(t('path.panel'), panelRows) +
      guideCard(t('path.system'), systemRows) +
      guideCard(t('path.fnknock'), fnkRows));
  }

  /* ---------------------------------------------------------- 通知设置 */

  var notifTimer = null;
  var lastEventId = 0;

  // 后端下发的渠道元数据：label/hint 是中文源文，双语走 labels_i18n / hints_i18n。
  // 前端不硬编码任何渠道字段，新增渠道只改后端一处。
  var SECRET_MARK = '__SET__';

  function channelTypeMeta(value) {
    var list = (state.notifications && state.notifications.channelTypes) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].value === value) return list[i];
    }
    return { value: value, label: value, hint: '', fields: [], secretFields: [] };
  }

  // 双语元数据：{key: {zh, en}}。当前语言没有就退中文原文，最后退后端下发的 label。
  function metaText(map, key, fallback) {
    if (!map) return fallback || '';
    var item = map[key];
    if (typeof item === 'string' && item) return item;
    if (item && typeof item === 'object') {
      var lang = currentLang() === 'en' ? 'en' : 'zh';
      if (item[lang]) return item[lang];
      if (item.zh) return item.zh;
      if (item.en && currentLang() !== 'en') return item.en;
    }
    return fallback || '';
  }

  // 渠道类型名：优先 type 级键 __label__，再按源文反查，最后用 value
  function channelTypeLabel(meta) {
    if (!meta) return '';
    var text = metaText(meta.labels_i18n, '__label__', '');
    if (!text && currentLang() === 'en' && meta.label_en) text = meta.label_en;
    return text || tSrc(meta.label) || meta.label || meta.value || '';
  }

  function channelTypeHint(meta) {
    if (!meta) return '';
    var text = metaText(meta.hints_i18n, '__hint__', '');
    if (!text && currentLang() === 'en' && meta.hint_en) text = meta.hint_en;
    return text || tSrc(meta.hint) || meta.hint || '';
  }

  // 字段双语表挂在字段自己身上（fields[].labels_i18n / hints_i18n）；
  // 渠道级 labels_i18n 只放类型级的 __label__ / __hint__，所以这里先读字段级。
  function fieldI18n(field, kind) {
    var map = field && field[kind];
    if (!map) return '';
    var lang = currentLang() === 'en' ? 'en' : 'zh';
    if (typeof map === 'string') return map;
    return map[lang] || map.zh || map.en || '';
  }

  function fieldLabel(meta, field) {
    return fieldI18n(field, 'labels_i18n') ||
      metaText(meta.labels_i18n, field.key, '') ||
      tSrc(field.label) || field.label || field.key;
  }

  function fieldHelp(meta, field) {
    return fieldI18n(field, 'hints_i18n') ||
      metaText(meta.hints_i18n, field.key, '') ||
      tSrc(field.hint) || field.hint || '';
  }

  // 密钥字段：后端用 secretFields 标注；没给就按 type=password 兜底
  function isSecretField(meta, field) {
    if (field && field.type === 'password') return true;
    var list = (meta && meta.secretFields) || [];
    return list.indexOf(field.key) >= 0;
  }

  // 各渠道类型需要的字段不同（Webhook 地址 / corpid+Secret+AgentId …），
  // 表单按后端元数据动态渲染，新增渠道类型时后端改配置即可。
  // 密钥字段：GET 回传的是 __SET__ 掩码，输入框必须留空 + 提示「已保存，留空保留原值」，
  // 绝不能把掩码回填进输入框 —— 否则整份设置保存时会被当成新密钥写盘。
  function renderChannelFields(typeValue, values) {
    var host = $('#chFields');
    if (!host) return;
    var meta = channelTypeMeta(typeValue);
    var fields = meta.fields || [];
    if (!fields.length) { host.innerHTML = ''; return; }
    host.innerHTML = fields.map(function (field) {
      var raw = values ? values[field.key] : undefined;
      var secret = isSecretField(meta, field);
      // 后端只要回传了掩码就按「已保存」处理，不管 secretFields 有没有标到它
      var storedMasked = (raw === SECRET_MARK) || (secret && raw && raw.stored);
      var value = (raw === null || raw === undefined || raw === SECRET_MARK)
        ? (field['default'] || '') : String(raw);
      if (storedMasked) value = '';
      var label = fieldLabel(meta, field) + (field.required ? t('notify.badgeRequired') : '');
      var help = fieldHelp(meta, field);
      var hint = help ? '<div class="help">' + esc(help) + '</div>' : '';
      if (storedMasked) {
        hint += '<div class="help secret-hint">' + esc(t('notify.secretSet')) + '</div>';
      }
      var control;
      var common = ' data-ch="' + esc(field.key) + '"' +
        (secret ? ' data-secret="1" autocomplete="new-password"' : '') +
        ' placeholder="' + esc(field.placeholder || '') + '"';
      if (field.type === 'select') {
        control = '<select' + common + '>' +
          (field.options || []).map(function (opt) {
            var optLabel = metaText(opt, 'labels_i18n', '') ||
              tSrc(opt.label) || opt.label || opt.value;
            return option(opt.value, optLabel, value);
          }).join('') + '</select>';
      } else {
        control = '<input type="' + (secret ? 'password' : 'text') + '"' + common +
          ' value="' + esc(value) + '" spellcheck="false">';
      }
      return '<div class="field"><label>' + esc(label) + '</label>' + control + hint + '</div>';
    }).join('');
  }

  // 开关统一用真正的 <button role="switch">：Tab 可达、Enter/Space 可切换、读屏能读出开关状态
  function switchToggle(attr, key, checked, label) {
    return '<button type="button" class="switch-track' + (checked ? ' on' : '') + '"' +
      ' role="switch" aria-checked="' + (checked ? 'true' : 'false') + '"' +
      ' aria-label="' + esc(label || key) + '" ' +
      attr + '="' + esc(key) + '"></button>';
  }

  function setSwitch(node, on) {
    if (!node) return;
    node.classList.toggle('on', !!on);
    node.setAttribute('aria-checked', on ? 'true' : 'false');
  }

  function switchRowFor(attr, key, label, checked, help) {
    return '<div class="field">' +
      '<div class="switch">' +
      switchToggle('data-toggle-' + attr, key, checked, label) +
      '<span>' + esc(label) + '</span>' +
      '</div>' +
      (help ? '<div class="help">' + esc(help) + '</div>' : '') +
      '</div>';
  }


  function fmtSize(bytes) {
    if (typeof bytes !== 'number' || isNaN(bytes)) return '—';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(2) + ' MB';
    return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  /* ------------------------------------------------------- 投递记录 */

  // 投递记录固定露出 5 条，其余在卡片里滚动。行高随正文行数与失败原因变化，
  // 所以按真实高度量（fitDeliveries）；写死 max-height 必定会在某一行中间切开。
  var DELIV_ROWS = 5;
  var DELIV_GAP = 8;
  var delivFitHandler = null;

  // 投递记录的事件名是后端的 ASCII 标识，界面按当前语言渲染
  var DELIVERY_EVENT_KEYS = {
    ban: 'notify.dvBan',
    unban: 'notify.dvUnban',
    serviceDown: 'notify.dvServiceDown',
    serviceRecover: 'notify.dvServiceRecover',
    update: 'notify.dvUpdate',
    test: 'notify.dvTest'
  };

  function deliveryEventLabel(event) {
    var key = DELIVERY_EVENT_KEYS[event];
    return key ? t(key) : t('notify.dvOther');
  }

  // 推送正文是「中文 / English」与「中文段 + 空行 + 英文段」的中英双语文本。
  // 英文界面取英文那一段，中文界面原样保留完整双语（用户可能转发给别人看）。
  function bilingualPick(text) {
    var raw = String(text === undefined || text === null ? '' : text);
    if (currentLang() !== 'en') return raw;
    var parts = raw.split('\n\n');
    if (parts.length > 1) return parts.slice(1).join('\n\n').trim();
    var slash = raw.indexOf(' / ');
    if (slash > 0) return raw.slice(slash + 3).trim();
    return raw;
  }

  function deliveryTime(at) {
    var seconds = Number(at) || 0;
    if (!seconds) return '—';
    // 后端给的是 epoch 秒；万一某处给了毫秒也别显示成 1970 年
    if (seconds > 1e11) seconds = Math.floor(seconds / 1000);
    // 精确到分钟：投递记录是一排流水，秒位只是噪音，多出来的宽度留给标题
    var d = new Date(seconds * 1000);
    if (isNaN(d.getTime())) return '—';
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function deliveryPayload() {
    if (state.deliv.data) return state.deliv.data;
    var data = (state.notifications && state.notifications.deliveries) || null;
    if (!data) return null;
    return (data.items ? data : { items: data, total: data.length, kept: data.length });
  }

  // 一条记录一行：结果药丸 → 标题 + 事件标签 → 正文（最多三行）→ 渠道与时间。
  // 失败行额外把原因单列一段：投递失败时「为什么」比「什么时候」有用得多。
  function deliveryRowHtml(item) {
    var ok = item.ok !== false;
    var title = bilingualPick(item.title) || t('notify.delivUntitled');
    var body = bilingualPick(item.body);
    var channel = String(item.channel || '').trim() || t('common.unnamed');
    var detail = String(item.detail || '').trim();
    var html = '<div class="nlogrow">' +
      '<span class="nlogstate ' + (ok ? 'ok' : 'err') + '">' +
      esc(ok ? t('notify.delivOkBadge') : t('notify.delivFailBadge')) + '</span>' +
      '<div class="nlogin">' +
      '<div class="nlogtop">' +
      '<span class="nlogtitle ellipsis">' + esc(title) + '</span>' +
      '<span class="nlogtag">' + esc(deliveryEventLabel(item.event)) + '</span>' +
      '</div>' +
      (body ? '<div class="nlogbody">' + esc(body) + '</div>' : '') +
      '<div class="nlogmeta">' +
      '<span class="ellipsis">' + esc(channel) + '</span>' +
      '<span class="sep">·</span>' +
      '<span>' + esc(deliveryTime(item.at)) + '</span>' +
      '</div>' +
      (!ok && detail ? '<div class="nlogerr">' + esc(detail) + '</div>' : '') +
      '</div></div>';
    return html;
  }

  function deliveryCardHtml() {
    var payload = deliveryPayload() || { items: [], total: 0, kept: 0, max: 0 };
    var items = payload.items || [];
    // 失败条数由后端按「全部记录」统计：切到「成功」筛选时手上一个失败记录
    // 都没有，若就地数一遍会得到 0，看起来像从来没失败过。
    var failed = Number(payload.fail) || 0;
    var max = Number(payload.max) || 0;
    // 卡片头一行放「标题 → 筛选 → 刷新 → 清空」：桌面端四个在同一条 flex 上；
    // 窄屏下筛选（.seg）按 .card-head .seg 的既有规则独占第二行，
    // 刷新与清空留在标题那一行 —— 三个筛选加两个动作挤在 390px 里会被压成
    // 短短的几截，标题也会被顶到第二行去。
    var html = '<div class="card">' +
      cardHead(t('notify.delivTitle'),
        '<div class="seg">' +
        [['all', 'notify.delivFilterAll'], ['ok', 'notify.delivFilterOk'], ['fail', 'notify.delivFilterFail']]
          .map(function (pair) {
            var label = t(pair[1]);
            var badge = (pair[0] === 'fail' && failed)
              ? '<span class="nlogbadge">' + failed + '</span>' : '';
            return '<button type="button" data-act="deliv-filter" data-status="' + pair[0] + '"' +
              (state.deliv.status === pair[0] ? ' class="on"' : '') + '>' + label + badge + '</button>';
          }).join('') +
        '</div>' +
        '<button class="btn sm" data-act="deliv-refresh">' + t('common.refresh') + '</button>' +
        // 「清空」清的是全部记录（不只是当前筛选下这几条），所以禁用条件看
        // 「一共还有没有记录」—— kept 是环形缓冲里的总条数。
        '<button class="btn sm danger" data-act="deliv-clear"' +
        (Number(payload.kept) ? '' : ' disabled') + '>' + t('notify.delivClear') + '</button>',
        'nlog-head') +
      '<p class="dim card-desc">' +
      esc(max ? t('notify.delivHint', { n: max }) : t('notify.delivHintNoMax')) + '</p>';

    if (!items.length) {
      html += '<div class="empty">' + t('notify.delivEmpty') + '</div>';
    } else {
      // 只露 5 条，其余在这里滚动；高度由 fitDeliveries() 事后量出来写死
      html += '<div class="nlog">' + items.map(deliveryRowHtml).join('') + '</div>';
    }
    // 同上：这是整张卡片的脚注，不是最后一条记录的附注。
    html += '<div class="card-note">' + esc(t('notify.delivNote')) + '</div></div>';
    return html;
  }

  // 把列表高度锁在前 5 行的实际高度上，多余的在卡片内滚动。
  // 行高不是常数（正文行数、原因长短都会变），所以必须实测，不能按行数乘。
  function fitDeliveries() {
    var box = $('#view .nlog');
    if (!box) return;
    box.style.maxHeight = 'none';
    var rows = box.children;
    if (!rows.length) return;
    var shown = Math.min(rows.length, DELIV_ROWS);
    var height = 0;
    for (var i = 0; i < shown; i++) height += rows[i].getBoundingClientRect().height;
    height += DELIV_GAP * (shown - 1);
    box.style.maxHeight = Math.ceil(height) + 'px';
  }

  function watchDeliveryFit() {
    if (delivFitHandler) window.removeEventListener('resize', delivFitHandler);
    // 转屏 / 拉窗口后一条记录的正文可能换行数，量出来的高度要跟着重算
    delivFitHandler = function () { fitDeliveries(); };
    window.addEventListener('resize', delivFitHandler);
  }

  function loadDeliveries() {
    var status = state.deliv.status || 'all';
    return api('notifications/deliveries?status=' + encodeURIComponent(status) + '&limit=120')
      .then(function (data) { state.deliv.data = data; })
      .catch(function () { /* 记录接口不可用不影响通知页其它部分 */ });
  }

  // 任何一次「刚发过推送」之后都要重新读一遍记录：测试按钮、渠道保存后
  // 只弹 toast 不刷列表，用户看到的永远是点测试之前的那份快照。
  function refreshDeliveries() {
    return loadDeliveries().then(function () {
      if (inSettingsTab('notify')) renderSettings();
    });
  }

  /* ---------------------------------------------------------- 通知设置 */

  // embedded=true 时嵌入设置页：不输出页面级 view-head，也不自己写宿主，
  // 直接把 HTML 串返回给调用方拼装。
  function renderNotifications(embedded) {
    var body = notificationsHtml();
    if (embedded) return body;
    var host = $('#view');
    host.innerHTML = '<div class="view-head"><h2>' + t('nav.notifications') + '</h2></div>' + body;
  }

  function notificationsHtml() {
    var data = state.notifications;
    if (!data) return t('fnk.loadingInline');
    var s = data.settings;

    // 三张竖排卡片：通知（总开关 + 子开关）→ 通知渠道 → 投递记录。
    // 卡片头「标题 + 间隙 + 行内动作」，动作紧贴标题右侧，不再单独占一行。
    var html = '';

    // ch-inline：窄屏默认是「标题独占整行、动作换到下一行」，这里只有一颗
    // 「保存设置」，照那条走会白占一整行 —— 与通知渠道、投递记录两张卡不一致。
    html += '<div class="card">' + cardHead(t('notify.masterTitle'),
      '<button class="btn sm primary" data-act="notif-save">' +
      t('common.saveSettings') + '</button>', 'ch-inline') +
      '<div class="help help-tight">' + esc(t('notify.hint')) + '</div>' +
      '<div class="swrow">' +
      '<div class="swtext"><div class="swname">' + esc(t('notify.enablePush')) + '</div>' +
      '<div class="hint">' + esc(t('notify.enablePushHelp')) + '</div></div>' +
      switchToggle('data-toggle-notif', 'enabled', s.enabled, t('notify.enablePush')) +
      '</div>' +
      '<div class="swrow">' +
      '<div class="swtext"><div class="swname">' + esc(t('notify.browserNotify')) + '</div>' +
      '<div class="hint">' + esc(t('notify.browserNotifyHelp')) + '</div></div>' +
      switchToggle('data-toggle-notif', 'browserNotify', s.browserNotify, t('notify.browserNotify')) +
      '</div>';

    // 事件开关逐个成行，与上面两个开关同一种排版
    (data.eventTypes || []).forEach(function (item) {
      var on = !!s.events[item.key];
      html += '<div class="swrow">' +
        '<div class="swtext"><div class="swname">' + esc(tSrc(item.label)) + '</div>' +
        (item.help ? '<div class="hint">' + esc(tSrc(item.help)) + '</div>' : '') +
        '</div>' +
        switchToggle('data-toggle-notif', 'events.' + item.key, on, tSrc(item.label)) +
        '</div>';
    });

    html += '<div class="swrow last">' +
      '<div class="swtext"><div class="swname">' + esc(t('notify.pollInterval')) + '</div>' +
      '<div class="hint">' + esc(t('notify.pollHelp')) + '</div></div>' +
      '<input type="number" id="notifInterval" min="10" max="3600" value="' +
      esc(s.pollInterval) + '">' +
      '</div>';

    var notifyF2b = data.fail2ban || {};
    html += '<div class="sep"></div><dl class="kv">' +
      kv('fail2ban', notifyF2b.installed
        ? (notifyF2b.running
          ? t('notify.badgeRunning')
          : t('notify.badgeStopped'))
        : t('dash.badgeNotInstalled')) +
      // 「未启用」是未就绪态，与「无响应」同色；已启用时这一格是「每 N 秒」，
      // 那是数字说明而不是状态词，保持普通文字。
      kv(t('notify.pollState'), s.enabled || s.browserNotify
        ? t('notify.pollEvery', { n: s.pollInterval })
        : '<span class="badge warn">' + t('notify.pollDisabled') + '</span>') +
      '</dl></div>';

    // 通知渠道：标题与「添加渠道」同一行（.ch-inline），窄屏也不拆行。
    // 一条渠道一行：左侧圆形铃铛 + 名称与「类型 · 状态」+ 右侧三个动作；
    // 名称单行省略，状态是纯文字（不是徽章）—— 徽章在 13px 的行里比文字还显眼，
    // 而「已启用 / 已停用」只是这一行的注脚。
    html += '<div class="card">' + cardHead(t('notify.channelsTitle'),
      '<button class="btn sm primary" data-act="channel-new">' +
      t('notify.addChannel') + '</button>', 'ch-inline');
    if (!s.channels.length) {
      html += '<div class="empty channels-empty">' +
        '<span class="empty-ic">' + BELL_ICON + '</span>' +
        esc(t('notify.channelsEmpty')) +
        '</div>';
    } else {
      html += '<div class="chlist">';
      s.channels.forEach(function (channel) {
        var typeLabel = channelTypeLabel(channelTypeMeta(channel.type));
        var testing = state.notifications.testing === channel.id;
        html += '<div class="chrow' + (channel.enabled ? '' : ' off') + '">' +
          '<span class="chico">' + BELL_ICON + '</span>' +
          '<div class="chin">' +
          '<div class="chname ellipsis">' + esc(channel.name || t('common.unnamed')) + '</div>' +
          '<div class="chmeta">' + esc(typeLabel + ' · ' +
            (channel.enabled ? t('notify.stateOn') : t('notify.stateOff'))) + '</div>' +
          '</div>' +
          '<div class="spacer"></div>' +
          '<button class="btn sm" data-act="channel-test" data-id="' + esc(channel.id) + '"' +
          (testing ? ' disabled' : '') + '>' +
          (testing ? t('notify.testing') : t('common.test')) + '</button>' +
          '<button class="btn sm" data-act="channel-edit" data-id="' + esc(channel.id) + '">' +
          t('common.edit') + '</button>' +
          '<button class="btn sm danger" data-act="channel-delete" data-id="' +
          esc(channel.id) + '">' + t('common.delete') + '</button>' +
          '</div>';
      });
      html += '</div>';
    }
    // 卡片脚注：与上面的渠道列表之间留出距离，否则说明会贴着最后一行渠道，
    // 看起来像那一行的一部分。.hint 没有上边距（它本来是给开关行做内嵌注脚的）。
    html += '<div class="card-note">' + esc(t('notify.channelsSupported')) + '</div></div>';

    // 投递记录
    html += deliveryCardHtml();
    return html;
  }

  function openChannelEditor(channel) {
    var isNew = !channel;
    var types = (state.notifications && state.notifications.channelTypes) || [];
    var firstType = types.length ? types[0].value : 'dingtalk';
    var item = channel || { id: '', type: firstType, name: '', enabled: true };
    var meta = channelTypeMeta(item.type);

    var body = '<div class="section-title">' + t('notify.channelInfo') + '</div>' +
      '<div class="field"><label>' + t('notify.channelType') + '</label>' +
      '<select id="chType">' +
      types.map(function (o) { return option(o.value, channelTypeLabel(o), item.type); }).join('') +
      '</select><div class="help" id="chHint">' + esc(channelTypeHint(meta)) + '</div></div>' +
      '<div class="field"><label>' + t('jail.colName') + '</label>' +
      '<input type="text" id="chName" value="' + esc(item.name) +
      '" placeholder="' + t('notify.namePlaceholder') + '"></div>' +
      '<div class="channel-fields" id="chFields"></div>' +
      '<div class="field"><div class="switch">' +
      switchToggle('data-toggle', 'chEnabled', item.enabled, t('notify.enableChannel')) +
      '<span data-bool-label="chEnabled">' + (item.enabled ? t('common.enable') : t('common.disable')) + '</span>' +
      '<input type="hidden" data-field="chEnabled" data-orig="' + (item.enabled ? 'true' : 'false') +
      '" value="' + (item.enabled ? 'true' : 'false') + '"></div></div>';

    var foot = (isNew ? '' : t('notify.removeChannelButton')) +
      '<div class="spacer"></div>' +
      '<button class="btn" data-act="drawer-close">' + t('common.cancel') + '</button>' +
      '<button class="btn" data-act="channel-test-draft">' + t('notify.testSend') + '</button>' +
      '<button class="btn primary" data-act="channel-save">' + t('notify.saveChannel') + '</button>';

    openDrawer(isNew ? t('notify.addTitle') : t('notify.editTitle'), body, foot);
    drawerCtx.channelId = item.id || null;
    // 记住哪些密钥字段原本就有值（GET 回传的是掩码）：编辑时留空表示沿用，
    // 校验不能把它们当成「必填未填」。
    drawerCtx.channelSecrets = {};
    var fieldList = meta.fields || [];
    fieldList.forEach(function (field) {
      if (!isSecretField(meta, field)) return;
      var raw = item[field.key];
      if (raw === SECRET_MARK || raw === true) drawerCtx.channelSecrets[field.key] = true;
    });
    renderChannelFields(item.type, item);
  }

  function draftChannel() {
    var enabledInput = $('#drawerBody [data-field="chEnabled"]');
    var meta = channelTypeMeta(($('#chType') || {}).value || 'generic');
    var channel = {
      id: drawerCtx.channelId || '',
      type: ($('#chType') || {}).value || 'generic',
      name: ($('#chName') || {}).value || '',
      enabled: !enabledInput || isOn(enabledInput.value),
    };
    Array.prototype.forEach.call($('#drawerBody').querySelectorAll('[data-ch]'), function (input) {
      var value = String(input.value || '').trim();
      var key = input.dataset.ch;
      // 密钥字段留空 = 用户没改：整条字段都不提交，让服务端按 id 沿用旧值。
      // 提交空串也等价，但不提交更明确 —— 不会出现「空串覆盖」这种可能。
      if (!value && isSecretField(meta, { key: key, type: input.type })) return;
      channel[key] = value;
    });
    return channel;
  }

  function validateChannel(channel) {
    var meta = channelTypeMeta(channel.type);
    var fields = meta.fields || [];
    for (var i = 0; i < fields.length; i++) {
      if (!fields[i].required) continue;
      if (channel[fields[i].key]) continue;
      // 编辑已有渠道时，原本已保存的密钥留空不算未填
      if (isSecretField(meta, fields[i]) &&
          (drawerCtx.channelSecrets || {})[fields[i].key]) continue;
      return t('err.fillField', { field: fieldLabel(meta, fields[i]) });
    }
    if (channel.type === 'wecom_app' && !/^\d+$/.test(channel.agentid || '')) {
      return t('err.agentIdNumeric');
    }
    return null;
  }

  function notifSettingsFromForm() {
    var settings = JSON.parse(JSON.stringify(state.notifications.settings));
    var input = $('#notifInterval');
    if (input) settings.pollInterval = parseInt(input.value, 10) || 30;
    return settings;
  }

  function saveNotifications(settings, button, message) {
    busy(button, true);
    return api('notifications', { method: 'PUT', body: { settings: settings } })
      .then(function (data) {
        state.notifications.settings = data.settings;
        if (message) toast(message, 'ok');
        restartBrowserNotify();
        return refresh();
      })
      .catch(function (err) { toast(localizeErr(err, 'err.saveFailed', { detail: err && err.message }), 'err'); })
      .finally(function () { busy(button, false); });
  }

  function ensureNotificationPermission(callback) {
    if (!('Notification' in window)) {
      toast(t('err.browserNoNotify'), 'warn');
      callback(false);
      return;
    }
    if (Notification.permission === 'granted') { callback(true); return; }
    if (Notification.permission === 'denied') {
      toast(t('err.notifyDenied'), 'warn');
      callback(false);
      return;
    }
    Notification.requestPermission().then(function (result) {
      callback(result === 'granted');
    }).catch(function () { callback(false); });
  }

  function stopBrowserNotify() {
    if (notifTimer) { clearInterval(notifTimer); notifTimer = null; }
  }

  function pollNotifEvents(prime) {
    api('notifications/events?since=' + lastEventId).then(function (data) {
      var events = data.events || [];
      if (prime) {
        if (events.length) lastEventId = events[events.length - 1].id;
        return;
      }
      events.forEach(function (event) {
        if (event.id > lastEventId) lastEventId = event.id;
        if (event.type === 'test') return;
        try {
          new Notification(event.title, { body: event.text, tag: 'f2b-' + event.id });
        } catch (e) { /* 某些浏览器在无 SW 时会抛错，忽略 */ }
      });
    }).catch(function () { /* 忽略轮询失败 */ });
  }

  function restartBrowserNotify() {
    stopBrowserNotify();
    var settings = state.notifications && state.notifications.settings;
    if (!settings || !settings.browserNotify) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    pollNotifEvents(true);
    notifTimer = setInterval(function () { pollNotifEvents(false); }, 15000);
  }

  /* ------------------------------------------------------------- 存储 */

  // 后端条目的 label 是中文源文。优先用 key 映射：EN 界面靠源文反查也能命中，
  // 但 key 映射不依赖字典顺序，新增条目时更稳。
  var STORAGE_KEY_MAP = {
    update_dir: 'stor.item.updateDir',
    backup_dir: 'stor.item.snapshotDir',
    server_log: 'stor.item.serverLog',
    server_log1: 'stor.item.serverLog1',
    install_log: 'stor.item.installLog',
    deliveries: 'stor.item.deliveries',
    events: 'stor.item.events',
    notifications: 'stor.item.notifications',
    backup_settings: 'stor.item.backupSettings',
    prefs: 'stor.item.prefs',
    fnknock: 'stor.item.fnknock',
    fnknock_log: 'stor.item.fnknockLog'
  };

  function storageItemLabel(item) {
    var key = STORAGE_KEY_MAP[item.key];
    if (key) return t(key);
    return tSrc(item.label) || item.label || item.key || '';
  }

  function storageReport() {
    return state.storage || null;
  }

  // 清理回收量按 target 估算：日志 = 日志类条目；备份 = 保留 keep 个之外的部分。
  // 后端才是最终答案（返回实测 freed），这里只用来在确认框里说清楚「预计回收多少」。
  function storageEstimate(target) {
    var data = storageReport();
    if (!data) return { bytes: 0, removed: 0, keep: 0 };
    // 后端至少保留 1 份备份，估算不能按 0 算成「全删」
    var keep = Math.max(1, Number(data.keep) || 0);
    // 日志清理会截断 server.log 与更新安装日志、并删掉轮转副本。
    // 安装日志位于 update/ 目录内部（nested），总量统计时不计，但清理时会真的回收。
    var logsBytes = 0;
    (data.items || []).forEach(function (item) {
      if (item.key === 'server_log' || item.key === 'server_log1' || item.key === 'install_log') {
        logsBytes += Number(item.bytes) || 0;
      }
    });
    var backups = (data.backups || []).slice().sort(function (a, b) {
      return (Number(b.mtime) || 0) - (Number(a.mtime) || 0);
    });
    var doomed = backups.slice(keep);
    var backupBytes = 0;
    doomed.forEach(function (item) { backupBytes += Number(item.size) || 0; });
    // 「全部清理」还会裁掉多余的安装包缓存（后端保留 updates_keep 份并豁免运行版本）
    var pkgBytes = 0;
    var pkgCount = 0;
    var updateKeep = Number(data.updates_keep) || 0;
    var packages = (data.packages || []).slice().sort(function (a, b) {
      return (Number(b.t) || 0) - (Number(a.t) || 0);
    });
    var currentVersion = String(data.current_version || '');
    packages.slice(updateKeep).forEach(function (item) {
      var name = String(item.name || '');
      // rollback.fpk 与当前运行版本的包后端永不删除，不能算进回收量
      if (name === 'rollback.fpk') return;
      if (currentVersion && name.indexOf(currentVersion) >= 0) return;
      pkgBytes += Number(item.bytes) || 0;
      pkgCount += 1;
    });
    if (target === 'logs') return { bytes: logsBytes, removed: 0, keep: keep };
    if (target === 'backups') return { bytes: backupBytes, removed: doomed.length, keep: keep };
    return { bytes: logsBytes + backupBytes + pkgBytes,
      removed: doomed.length + pkgCount, keep: keep };
  }

  function storageEstimateText(target) {
    var est = storageEstimate(target);
    if (!est.bytes) return { text: t('stor.estimateNone'), bytes: 0 };
    return { text: t('stor.estimate', { size: fmtSize(est.bytes) }), bytes: est.bytes };
  }

  function renderStorage(embedded) {
    var body = storageHtml();
    if (embedded) return body;
    $('#view').innerHTML = '<div class="view-head"><h2>' + t('nav.storage') + '</h2></div>' + body;
  }

  /* 存储分区：一张卡里放「合计 → 明细表 → 清理按钮 → 安装包缓存」。
     明细表的路径不再单独占一列（列一多，窄屏下整表要横向滚动），
     改成「项目名一行 + 路径与标签一行」的双行单元格。 */
  function storageHtml() {
    var data = storageReport();
    if (!data) return '<div class="card">' + t('fnk.loadingInline') + '</div>';

    var items = (data.items || []).slice().sort(function (a, b) {
      return (Number(b.bytes) || 0) - (Number(a.bytes) || 0);
    });
    var packages = (data.packages || []).slice().sort(function (a, b) {
      return (Number(b.t) || 0) - (Number(a.t) || 0);
    });
    var updateKeepN = Number(data.updates_keep) || 0;
    // 当前运行的版本号：安装包文件名里带它，就是「当前版本」那个包
    var currentVersion = String(data.current_version || '');
    // 安装包真正落盘的目录（后端给的是 @apphome 下的工作区，不是 @appdata/update）
    var pkgDir = String(data.packages_dir || '');
    var logEst = storageEstimateText('logs');
    var backupEst = storageEstimateText('backups');
    var allEst = storageEstimateText('all');

    // ch-inline：窄屏默认是「标题独占整行、动作换到下一行」，这里只有一个刷新按钮，
    // 照那条走会白占一整行，按钮落到标题下面也像是在操作整页。
    var html = '<div class="card">' + cardHead(t('stor.usageTitle'),
      '<button class="btn sm" data-act="storage-refresh">' + t('common.refresh') + '</button>',
      'ch-inline') +
      '<p class="dim card-desc">' + esc(t('stor.hint')) + '</p>';

    // 合计条：标签 / 数值 / 目录三段同一行基线对齐
    html += '<div class="storage-total">' +
      '<span class="k">' + t('stor.total') + '</span>' +
      '<b class="mono">' + esc(fmtSize(data.total || 0)) + '</b>' +
      '<span class="faint mono">' + esc(data.var_dir || '—') + '</span>' +
      '</div>';

    if (!items.length) {
      html += '<div class="faint">' + t('stor.empty') + '</div>';
    } else {
      html += '<div class="bscroll storage-scroll"><div class="table-wrap">' +
        '<table class="ttable tstorage"><thead><tr>' +
        '<th>' + t('stor.colItem') + '</th>' +
        '<th class="num" style="width:96px">' + t('common.size') + '</th>' +
        '<th class="num hide-sm" style="width:78px">' + t('stor.colFiles') + '</th>' +
        '</tr></thead><tbody>';
      items.forEach(function (item) {
        var files = (item.files === undefined || item.files === null) ? '—' : String(item.files);
        html += '<tr><td class="sname">' +
          '<div class="ellipsis">' + esc(storageItemLabel(item)) +
          (item.nested ? ' <span class="chip">' + esc(t('stor.nested')) + '</span>' : '') +
          '</div>' +
          '<div class="sub mono ellipsis" title="' + esc(item.path || '') + '">' +
          esc(item.path || '') + '</div>' +
          '</td>' +
          '<td class="num mono">' + esc(item.bytes ? fmtSize(item.bytes) : '—') + '</td>' +
          '<td class="num mono hide-sm">' + esc(files) + '</td>' +
          '</tr>';
      });
      html += '</tbody></table></div></div>';
    }

    // 清理动作：三个常规清理在左，「全部清理」用危险态推到最右
    html += '<div class="sep"></div>' +
      '<div class="row wrap" style="gap:8px">' +
      '<button class="btn" data-act="storage-clean" data-target="backups" title="' +
      esc(backupEst.text) + '">' + t('stor.cleanBackups') + '</button>' +
      '<span class="faint" style="font-size:12.5px">' + esc(t('stor.keepNote', { n: data.keep || 2 })) +
      '</span>' +
      '<button class="btn" data-act="storage-clean" data-target="logs" title="' +
      esc(logEst.text) + '">' + t('stor.cleanLogs') + '</button>' +
      '<div class="spacer"></div>' +
      '<button class="btn danger" data-act="storage-clean" data-target="all" title="' +
      esc(allEst.text) + '">' + t('stor.cleanAll') + '</button>' +
      '</div>' +
      '<div class="card-note">' + esc(t('stor.noteKeep')) + '</div>';

    // 安装包缓存
    html += '<h4 class="storage-h4">' + t('stor.packagesTitle') + '</h4>';
    if (!packages.length) {
      // 空态说清「什么时候会有包」：一键升级下载的包留在这里，
      // 从没升级过自然一个也没有 —— 不说的话看起来像功能坏了。
      html += '<div class="faint">' + esc(t('stor.packagesEmpty')) + '</div>';
    } else {
      html += '<div class="bscroll storage-scroll"><div class="table-wrap">' +
        '<table class="ttable tstorage tpkg"><thead><tr>' +
        '<th>' + t('common.name') + '</th>' +
        '<th class="num" style="width:96px">' + t('common.size') + '</th>' +
        '</tr></thead><tbody>';
      packages.forEach(function (item) {
        // 文件名与「当前版本 / 未下载完」标记同一行，时间单独占第二行；
        // 手机上名称独占首行、时间与标记挪到第二行（见 CSS 的 order 规则）。
        var isCurrent = currentVersion && String(item.name).indexOf(currentVersion) >= 0;
        var flag = item.partial
          ? '<span class="pkgflag"><span class="chip err">' + esc(t('stor.partialBadge')) + '</span></span>'
          : (isCurrent
            ? '<span class="pkgflag"><span class="tagcur">' + esc(t('stor.currentBadge')) + '</span></span>'
            : '');
        html += '<tr><td class="sname">' +
          '<div class="pkgrow">' +
          '<span class="pkgname mono" title="' + esc(item.name) + '">' + esc(item.name) + '</span>' +
          flag +
          '<span class="pkgtime">' + esc(fmtTime(item.t)) + '</span>' +
          '</div></td>' +
          '<td class="num mono">' + esc(fmtSize(item.bytes || 0)) + '</td>' +
          '</tr>';
      });
      html += '</tbody></table></div></div>';
    }
    // 目录位置与保留份数合成一句脚注。分两行会连着出现两个 12px 间距的
    // 地块，看着像两段互不相关的补充说明；它俩讲的其实是同一个地方。
    var pkgNotes = [];
    if (pkgDir) pkgNotes.push(t('stor.packagesDir', { path: pkgDir }));
    if (updateKeepN) pkgNotes.push(t('stor.keepNote', { n: updateKeepN }));
    if (pkgNotes.length) {
      html += '<div class="card-note">' + esc(pkgNotes.join(' ')) + '</div>';
    }
    html += '</div>';

    // 备份文件清单不在这里：存储页只回答「谁占了空间、能回收多少」，
    // 文件的恢复 / 删除在「维护」分区里做，同一份清单只出现一次。
    return html;
  }


  function cleanStorage(target, button) {
    var data = storageReport() || {};
    // keep 只作用于归档备份；配置快照（20）与安装包（2）由后端固定
    var keep = Math.max(1, Number(data.keep) || 0);
    var est = storageEstimate(target);
    var message;
    if (target === 'logs') {
      message = t('stor.confirmLogs', { size: fmtSize(est.bytes) });
    } else if (target === 'backups') {
      message = t('stor.confirmBackups', {
        n: keep, snapshot: Number(data.snapshot_keep) || 0, size: fmtSize(est.bytes)
      });
    } else {
      message = t('stor.confirmAll', {
        n: keep,
        snapshot: Number(data.snapshot_keep) || 0,
        packages: Number(data.updates_keep) || 0,
        size: fmtSize(est.bytes)
      });
    }
    // 标题跟着动作走：「清理日志 / 清理旧备份 / 全部清理」三种，按钮文案一致。
    // 这句话里逐行列出了「保留几个」，用站内模态才能把换行与数字排整齐。
    var titleKey = target === 'logs' ? 'stor.cleanLogs'
      : (target === 'backups' ? 'stor.cleanBackups' : 'stor.cleanAll');
    confirmDanger(message, { title: t(titleKey), ok: t(titleKey) }).then(function (yes) {
      if (!yes) return;
      busy(button, true);
      return api('storage/cleanup', { method: 'POST', body: { target: target, keep: keep } })
        .then(function (result) {
          // 「升级下载/安装进行中」后端可能回 200 + {ok:false, busy:true}，
          // 也可能被路由映射成 409，两种都要认。
          if (result && (result.busy === true || result.ok === false)) {
            if (result.busy === true || result.error === 'busy') {
              toast(t('stor.busy'), 'warn');
              return null;
            }
            toast(localizeErr({ message: result.detail }, 'err.cleanFailed', { detail: result.detail }), 'err');
            return refresh();
          }
          // 后端顺手带回了清理后的最新报告，省一次往返
          if (result && result.storage) state.storage = result.storage;
          var freed = Number(result && result.freed) || 0;
          var removed = Number(result && result.removed) || 0;
          if (!freed && !removed) toast(t('stor.cleanedNothing'), 'ok');
          else toast(t('stor.cleaned', { size: fmtSize(freed), removed: removed }), 'ok');
          // detail 只放失败的路径，不当文案用
          if (result && result.detail) toast(t('stor.cleanFailed', { detail: result.detail }), 'warn', 'long');
          return refresh();
        })
        .catch(function (err) {
          if (err && err.status === 409) { toast(t('stor.busy'), 'warn'); return; }
          toast(localizeErr(err, 'err.cleanFailed', { detail: err && err.message }), 'err');
        })
        .finally(function () { busy(button, false); });
    });
  }

  /* ------------------------------------------------------------- 更新 */

  /* 四角星：状态条与横幅共用同一份路径。原先横幅和状态条各画各的，
     一边四角星一边五角星，同一个「发现新版本」在两处长得不一样。 */
  var SPARK_PATH = '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/>' +
    '<path d="M18 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>';

  // 后端的 reason 是机器码（not_checked / no_release / rate_limited …），
  // 用本地模板翻成人话；认不出来的码再把 detail 原样显示，绝不把码直接甩给用户。
  var UPDATE_REASON_KEYS = {
    not_checked: 'update.reasonNotChecked',
    no_release: 'update.reasonNoRelease',
    not_found: 'update.reasonNotFound',
    rate_limited: 'update.reasonRateLimited',
    timeout: 'update.reasonTimeout',
    network: 'update.reasonNetwork',
    parse: 'update.reasonParse',
    http: 'update.reasonHttp',
    error: 'update.reasonError',
    unknown_current: 'update.reasonUnknownCurrent'
  };

  // 数值段比较：26.11.10 要判为高于 26.11.9（字符串比较会判反）。
  function compareVersions(a, b) {
    var pa = String(a || '').replace(/^v/i, '').split('.');
    var pb = String(b || '').replace(/^v/i, '').split('.');
    var n = Math.max(pa.length, pb.length);
    for (var i = 0; i < n; i += 1) {
      var x = parseInt(pa[i], 10);
      var y = parseInt(pb[i], 10);
      if (isNaN(x)) x = 0;
      if (isNaN(y)) y = 0;
      if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
  }

  function updateInfo() {
    return state.update.info || null;
  }

  // 后端的 error / reason / notes 都是中文源文。英文界面能反查到译文就用译文，
  // 查不到就退到本地通用文案，绝不能把中文漏到英文界面上。
  function localizedSource(text, fallbackKey) {
    text = String(text === undefined || text === null ? '' : text).trim();
    if (!text) return '';
    var translated = tSrc(text);
    if (translated && translated !== text) return translated;
    if (currentLang() === 'en' && /[\u4e00-\u9fff]/.test(text)) return t(fallbackKey);
    return text;
  }

  // 状态条图标：已最新与发现新版本都用四角星（同一份路径），检查失败用感叹号。
  function updateStatusIcon(kind) {
    var open = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
      'stroke-linecap="round" stroke-linejoin="round">';
    if (kind === 'fresh') {
      return open + SPARK_PATH + '</svg>';
    }
    if (kind === 'failed') {
      return open + '<circle cx="12" cy="12" r="8.5"/><path d="M12 8v5"/><path d="M12 16.2v.01"/></svg>';
    }
    return open + SPARK_PATH + '</svg>';
  }


  function renderUpdate(embedded) {
    var body = updateHtml();
    if (embedded) return body;
    $('#view').innerHTML = '<div class="view-head"><h2>' + t('nav.update') + '</h2></div>' + body;
  }

  // 一句话说明 + 单张卡片：卡片头带「打开发布页面」，版本对比与状态条在卡片里，
  // 说明与仓库信息在下面 —— 整页只有一张卡，不散成多个 fragment。
  function updateHtml() {
    var info = updateInfo();
    var current = (info && info.current) ||
      (state.meta && state.meta.app && state.meta.app.version) || '—';
    var hasUpdate = !!(info && info.has_update);
    var latest = (info && info.latest) || (info && info.ok ? current : '—');
    // 本地版本可能高于线上最新（装了还没发布的内测包）：这时「最新版本」
    // 显示线上那个更低的号会让人误以为要降级，直接跟当前版本对齐。
    if (latest !== '—' && compareVersions(latest, current) < 0) latest = current;
    // not_checked 是「还没查过」，不是失败：面板刚启动时会短暂出现
    var failed = !!(info && info.ok === false && info.reason && info.reason !== 'not_checked');
    var checking = !!state.update.checking;

    // 页首不再放一句概括整页的说明：页面标题、卡片标题、状态条三处已经把
    // 「谁在检查、有没有新版本、能做什么」讲完了，再加一句只是重复。
    var html = '';

    var releaseUrl = (info && info.html_url) || '';
    if (!releaseUrl) {
      var repoSlug = (info && info.repo) || 'Smi13zZ/fail2ban';
      releaseUrl = 'https://github.com/' + repoSlug + '/releases';
    }
    // 卡片头：标题与说明叠在一起吃掉左侧宽度，按钮固定在右侧。
    // 说明不再单独占一行挂在卡片头下面 —— 那样窄屏上它会先折成两行、
    // 再把按钮顶到下一行，标题区因此散成三块。
    html += '<div class="card">' +
      '<div class="card-head ch-stack">' +
      '<div class="ch-main"><h3>' + esc(t('update.title')) + '</h3>' +
      '<div class="hint">' + esc(t('update.desc')) + '</div></div>' +
      '<div class="spacer"></div>' +
      '<a class="btn sm" href="' + esc(releaseUrl) + '" target="_blank" ' +
      'rel="noopener noreferrer">' + t('update.release') + '</a></div>';

    // 当前 -> 最新
    html += '<div class="vhero">' +
      '<div class="vcol"><div class="vk">' + t('update.current') + '</div>' +
      '<div class="vv">v' + esc(current) + '</div></div>' +
      '<div class="varrow" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
      'stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M13 6l6 6-6 6"/></svg>' +
      '</div>' +
      '<div class="vcol"><div class="vk">' + t('update.latest') + '</div>' +
      '<div class="vv' + (hasUpdate ? ' fresh' : '') + '">' +
      (latest && latest !== '—' ? 'v' + esc(latest) : '—') + '</div></div>' +
      '</div>';

    // 状态条：标题 + 副标题 + 右侧两个动作（检查 / 一键更新）
    var title, sub, tone;
    if (failed) {
      title = t('update.checkFailed');
      var reasonKey = UPDATE_REASON_KEYS[String(info.reason || '')];
      sub = reasonKey ? t(reasonKey) : localizedSource(info.detail || info.error, 'common.unknownError');
      tone = '';
    } else if (hasUpdate) {
      title = t('update.newTitle');
      sub = t('update.newSub');
      tone = ' has';
    } else {
      title = t('update.upTitle');
      sub = t('update.upSub');
      tone = '';
    }

    html += '<div class="vstatus' + tone + '">' +
      '<span class="vsic">' + updateStatusIcon(failed ? 'failed' : (hasUpdate ? 'fresh' : 'idle')) + '</span>' +
      '<div class="vstext"><b>' + esc(title) + '</b>' +
      (sub ? '<span>' + esc(sub) + '</span>' : '') + '</div>' +
      '<div class="vactions">' +
      '<button class="btn sm" data-act="update-check"' + (checking ? ' disabled' : '') + '>' +
      '<span class="ic' + (checking ? ' spinning' : '') + '">' + REFRESH_ICON + '</span>' +
      (checking ? t('update.checking') : t('update.check')) + '</button>' +
      (hasUpdate
        ? '<button class="btn sm primary" data-act="update-install">' +
          '<span class="ic">' + DOWNLOAD_ICON + '</span>' + t('update.install') + '</button>'
        : '') +
      '</div></div>';

    // 上次升级失败的原因：遮罩关掉之后 toast 也就没了，
    // 这一行留在页面上，用户回头能看清是下载失败、校验失败还是安装脚本没起来。
    // 顶部的失败条被用户关掉之后，这里仍然留着 —— 两处同源但各自可独立消失。
    if (state.update.error) {
      html += '<div class="update-error">' + esc(state.update.error) + '</div>';
      /* 安装日志：只在失败时展开。升级途中这堆输出用户看不懂也帮不上忙，
         失败时它是唯一能说清卡在哪一步的证据。服务端已滤掉 appcenter-cli
         的转圈帧，只留 === 与 [Info] 行。 */
      if (state.update.installLog) {
        html += '<div class="upinstalllog">' +
          '<div class="upinstalllog-head">' + esc(t('update.installLog')) + '</div>' +
          '<pre class="upinstalllog-body">' + esc(state.update.installLog) + '</pre>' +
          '</div>';
      }
    }
    // 回滚包不存在时必须诚实说明：安装失败时没有自动回滚这回事，
    // 继续写「失败会自动回滚」等于承诺一件不会发生的事。
    if (state.update.rollback === false && hasUpdate && !state.update.error) {
      html += '<div class="update-error subtle">' + esc(t('update.noRollbackNotice')) + '</div>';
    }

    // 版本更新说明：可滚动、限高，长 changelog 不会把卡片撑成一屏多。
    // 标题用卡片内的 h3（与「版本与更新」同一档），不再用大写的 .section-title：
    // 那是页面里分组用的标签体，放在这里比卡片标题还轻，看着像两套排版。
    html += '<div class="sep"></div><h3>' + esc(t('update.notes')) + '</h3>';
    /* 优先 notes_md：走发布订阅源兜底时，notes 是给推送用的摊平文本
       （加粗、列表标记都被去掉了），拿它渲染等于丢了排版；
       notes_md 保留了 Markdown 结构。走接口时没有 notes_md，回落 notes。 */
    var notesText = (info && (info.notes_md || info.notes)) || '';
    if (notesText) {
      /* 正文是 Markdown，交给 md.js 渲染成 HTML 再插入。渲染器先把整段转义
         再套标签，所以正文里的 <script> / javascript: 链接执行不了 ——
         这里绝不能写成 esc() 之后再用正则把标签换回来，那样等于自己开后门。 */
      html += '<div class="relnotes md">' + renderNotes(notesText) + '</div>';
    } else {
      html += '<div class="faint">' + t('update.notesEmpty') + '</div>';
    }

    // 仓库 / 上次检查 / 发布时间
    html += '<div class="sep"></div><dl class="kv">' +
      kv(t('update.repo'), '<span class="mono">' + esc((info && info.repo) || '—') + '</span>') +
      kv(t('update.checkedLabel'), info && info.checked_at
        ? esc(fmtTimeMin(Number(info.checked_at))) +
          (info && info.cached ? ' · ' + esc(t('update.cachedHint')) : '')
        : esc(t('update.neverChecked'))) +
      kv(t('update.publishedAt'), esc(info && info.published_at
        ? String(info.published_at).slice(0, 10) : '—')) +
      '</dl>';

    // 卡片脚注：这句讲的是自动检查的节奏，属于整张卡的注解，
    // 不是上面某个字段的说明 —— 与「存储 / 通知」两张卡的脚注同一档。
    // 放在键值清单之后、代理块之前：代理块自己有 border-top 当作分界，
    // 脚注夹在两条线中间会拉出一段只放一行的空档。
    html += '<div class="card-note">' + esc(t('update.autoCheck')) + '</div>';

    /* 更新代理：设备直连 GitHub 不通时用。只作用于「查新版本」与「下载更新包」，
       不动封禁/通知那些请求 —— 用户配它是为了连 GitHub，不是让整个面板绕道。
       输入框的值走 state.prefs.updateProxy，保存打到 /api/prefs。

       `.proxybox` 自带 border-top，这里不再叠一条 `.sep`：两条线中间只有
       sep 的 14px 与 proxybox 的 16px 外边距，手机上 30px 的空档里横着两道
       几乎重合的细线，看着像画错了。留着 proxybox 那条就够。 */
    var proxyVal = String((state.prefs && state.prefs.updateProxy) || '');
    html += '<div class="proxybox">' +
      '<div class="proxyhead">' + esc(t('update.proxyTitle')) + '</div>' +
      '<div class="hint">' + esc(t('update.proxyDesc')) + '</div>' +
      '<div class="row wrap" style="gap:8px;align-items:center">' +
      '<input class="input mono" type="text" id="upProxyInput" style="flex:1 1 220px"' +
      ' placeholder="' + esc(t('update.proxyPlaceholder')) + '"' +
      ' value="' + esc(proxyVal) + '">' +
      '<button class="btn sm" type="button" data-act="update-proxy-save">' +
      esc(t('update.proxySave')) + '</button>' +
      (proxyVal ? '<button class="btn sm" type="button" data-act="update-proxy-clear">' +
        esc(t('update.proxyClear')) + '</button>' : '') +
      '</div>' +
      '<div class="hint">' + esc(t('update.proxyHint')) + '</div>' +
      '</div>';

    /* GitHub Token：匿名 API 额度按出口 IP 每小时 60 次，家用宽带是共享 IP，
       经常抢不到 —— 表现就是「检查更新提示限流」。带上 token 是 5000 次/小时、
       按 token 计，而且走完整 JSON 接口，不必退到 atom 那种摊平过的 HTML。 */
    var tokenVal = String((state.prefs && state.prefs.updateToken) || '');
    html += '<div class="proxybox">' +
      '<div class="proxyhead">' + esc(t('update.tokenTitle')) + '</div>' +
      '<div class="hint">' + esc(t('update.tokenDesc')) + '</div>' +
      '<div class="row wrap" style="gap:8px;align-items:center">' +
      '<input class="input mono" type="password" id="upTokenInput" style="flex:1 1 220px"' +
      ' autocomplete="off" placeholder="' + esc(t('update.tokenPlaceholder')) + '"' +
      ' value="' + esc(tokenVal) + '">' +
      '<button class="btn sm" type="button" data-act="update-token-save">' +
      esc(t('update.tokenSave')) + '</button>' +
      (tokenVal ? '<button class="btn sm" type="button" data-act="update-token-clear">' +
        esc(t('update.tokenClear')) + '</button>' : '') +
      '</div>' +
      '<div class="hint">' + esc(t('update.tokenHint')) + '</div>' +
      '<div class="hint">' + esc(t('update.tokenHowto')) + '</div>' +
      quotaLine() +
      '</div>';

    html += '</div>';
    return html;
  }

  /* 配额那一行。数据来自 /api/update 返回的 quota（后端从 x-ratelimit-* 抓）。
     没查过就什么都不显示；查过就写明是匿名还是带 token、还剩多少。 */
  function quotaLine() {
    var info = updateInfo() || {};
    var q = info.quota || {};
    /* GitHub 回 401 时响应头里没有 x-ratelimit-*，额度必然是空的。
       这是唯一能行动的一种：告诉用户去把 Token 重填一遍，而不是
       「暂时读不到」（那句听着像等一会儿就好）。 */
    if (q.auth_invalid) {
      return '<div class="hint">' + esc(t('update.quotaAuthInvalid')) + '</div>';
    }
    if (!q || (q.limit === undefined && q.remaining === undefined)) {
      // 没拿到额度数字也不能整行消失：这一行是「token 有没有生效」的唯一线索。
      if (q && q.authenticated !== undefined) {
        return '<div class="hint">' + esc(t('update.quotaUnknown', {
          mode: q.authenticated ? t('update.quotaAuthed') : t('update.quotaAnon')
        })) + '</div>';
      }
      return '';
    }
    var text = t('update.quotaLine', {
      remaining: q.remaining === undefined ? '—' : q.remaining,
      limit: q.limit === undefined ? '—' : q.limit,
      mode: q.authenticated ? t('update.quotaAuthed') : t('update.quotaAnon')
    });
    return '<div class="hint">' + esc(text) + '</div>';
  }


  // 侧栏「设置」入口与设置页「更新」标签各一个红点，来源同一个 has_update。
  // 标签条那个只在设置页里存在（每次重绘重建），所以两个 id 分开查、各自判空。
  function paintUpdateDot() {
    var info = updateInfo();
    var on = !!(info && info.has_update);
    var navDot = $('#navUpdateDot');
    if (navDot) navDot.hidden = !on;
    var tabDot = $('#setUpdateDot');
    if (tabDot) tabDot.hidden = !on;
  }

  /* 新版本提示条：每个页面都出现，直到用户关掉它。
     与「设置 → 更新」里的状态条同源（state.update），所以两边不会打架：
     检查出有新版 → 横幅出现；点「立即升级」→ 直接进升级流程；
     点「查看详情」→ 跳到设置里的更新分区看发布说明。 */
  var upBannerDismissed = false;

  var UPBANNER_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round">' + SPARK_PATH + '</svg>';
  var UPBANNER_CLOSE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  function paintUpdateBanner() {
    var banner = $('#upBanner');
    if (!banner) return;
    var info = updateInfo() || {};
    var current = (info.current || (state.meta && state.meta.app && state.meta.app.version) || '');
    var show = !!info.has_update && !upBannerDismissed;
    banner.hidden = !show;
    if (!show) return;
    var icon = $('#upBannerIcon');
    if (icon && !icon.firstChild) icon.innerHTML = UPBANNER_ICON;
    var closeIcon = $('#upBannerCloseIcon');
    if (closeIcon && !closeIcon.firstChild) closeIcon.innerHTML = UPBANNER_CLOSE_ICON;
    var title = $('#upBannerTitle');
    if (title) title.textContent = t('update.bannerTitle', { latest: info.latest || '—', current: current || '—' });
    var sub = $('#upBannerSub');
    if (sub) sub.textContent = t('update.bannerSub');
    var detail = $('#upBannerDetail');
    if (detail) detail.textContent = t('update.bannerDetail');
    // 横幅的「一键更新」只有一个文字 span（不再带图标：横幅本就窄，
    // 图标会把文字挤到换行，而且这排里已经有「查看详情」这个动作）。
    var installLabel = $('#upBannerInstallLabel');
    if (installLabel) installLabel.textContent = t('update.install');
  }

  function dismissUpdateBanner() {
    upBannerDismissed = true;
    paintUpdateBanner();
  }

  /* 更新失败条：任意页面都能看到的一句话 + 「查看详情」+ 单独关闭。
     从横幅或概览页发起更新、失败后用户往往不在设置页，失败原因只渲染在设置卡片
     里等于没有反馈 —— 这一条独立于设置页，是唯一还看得见的地方。 */
  // 失败条左侧用叉号：这条同时表达「出错了」和「可以关掉」，与横幅的星标区分开。
  var UPFAIL_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  function paintUpdateFail() {
    var bar = $('#upFail');
    if (!bar) return;
    var text = state.update.failText || '';
    bar.hidden = !text;
    if (!text) return;
    var icon = $('#upFailIcon');
    if (icon && !icon.firstChild) icon.innerHTML = UPFAIL_ICON;
    var closeIcon = $('#upFailCloseIcon');
    if (closeIcon && !closeIcon.firstChild) closeIcon.innerHTML = UPBANNER_CLOSE_ICON;
    var body = $('#upFailText');
    if (body) body.textContent = text;
    var detail = $('#upFailDetail');
    if (detail) detail.textContent = t('update.bannerDetail');
    var close = $('#upFailClose');
    if (close) {
      close.title = t('update.dismissFail');
      close.setAttribute('aria-label', t('update.dismissFail'));
    }
  }

  function dismissUpdateFail() {
    // 只关掉这条；state.update.error 留着，设置页那一行还在 —— 用户回头进设置
    // 依然能看到刚才为什么失败。
    state.update.failText = '';
    paintUpdateFail();
  }

  function openUpdateSection() {
    setSettingsTab('update');
    setView('settings', 'update');
  }

  // 版本检查有独立节流：成功查过 30 分钟内不再自动查，失败只冷却 5 分钟
  // （失败也压半小时的话，用户刚断网恢复就看不到红点）。手动点不受节流限制。
  var UPDATE_REFRESH_MS = 30 * 60 * 1000;
  var UPDATE_RETRY_MS = 5 * 60 * 1000;
  var updateTimer = null;

  function updateCheckDue() {
    var info = state.update;
    if (info.checking) return false;
    if (info.lastCheckAt && Date.now() - info.lastCheckAt < UPDATE_REFRESH_MS) return false;
    if (info.lastFailAt && Date.now() - info.lastFailAt < UPDATE_RETRY_MS) return false;
    return true;
  }

  function checkUpdate(force, button) {
    if (state.update.checking) return Promise.resolve();
    state.update.checking = true;
    if (inSettingsTab('update')) renderSettings();
    if (button) busy(button, true);
    return api('update' + (force ? '?force=1' : ''))
      .then(function (info) {
        state.update.info = info;
        // 时间戳只在查成功时更新：一次断网失败不该让下次补查再等 30 分钟
        state.update.lastCheckAt = Date.now();
        state.update.lastFailAt = 0;
        paintUpdateDot();
        paintUpdateBanner();
        if (force && info && info.has_update) {
          toast(t('update.foundToast', { version: info.latest }), 'ok');
        } else if (force && info && info.ok !== false) {
          toast(t('update.toastUpToDate'), 'ok', 'quiet');
        }
        return info;
      })
      .catch(function (err) {
        state.update.lastFailAt = Date.now();
        if (inSettingsTab('update')) {
          toast(t('update.failed', { detail: localizeErr(err, 'err.checkUpdateFailed', { detail: err && err.message }) }), 'err');
        }
        return null;
      })
      .finally(function () {
        state.update.checking = false;
        if (button) busy(button, false);
        if (inSettingsTab('update')) renderSettings();
      });
  }

  // 升级遮罩：进度区高度固定，百分比只增不减；没有总量可测的阶段显示「准备中…」。
  // 阶段文案一律由这里按当前语言拼 —— 后端只发语言中立的状态，它给的 detail
  // 是中文回退文本，直接显示会让英文界面冒出中文。
  var UP_PHASE_KEYS = {
    idle: 'update.stagePreparing',
    preparing: 'update.stagePreparing',
    // checking：点下按钮后先确认版本信息的那一小段。必须与「正在下载」分开，
    // 否则进度条看起来已经开始跑了，实际上一个字节都还没到。
    checking: 'update.stageChecking',
    check: 'update.stageChecking',
    download: 'update.phaseDownload',
    downloading: 'update.phaseDownload',
    verify: 'update.phaseVerify',
    verifying: 'update.phaseVerify',
    uninstall: 'update.phaseUninstall',
    uninstalling: 'update.phaseUninstall',
    // 后端走到 installing 时，安装包已经下完并校验过，脚本也已拉起 ——
    // 这一步实际发生的是「面板即将被替换，服务正在重启」。
    // 写成「正在安装新版本」会让人以为还有很长的下载/安装可看。
    install: 'update.installingReady',
    installing: 'update.installingReady',
    start: 'update.phaseStart',
    starting: 'update.phaseStart',
    rollback: 'update.phaseRollback',
    done: 'update.phaseDone',
    finished: 'update.phaseDone',
    failed: 'update.phaseFailed',
    error: 'update.phaseFailed'
  };

  // 认不出来的阶段不假装在「准备中」：退回后端给的 detail（中文回退文本），
  // 英文界面再按源文反查一次译文，查不到才原样显示。
  function upPhaseText(phase, detail) {
    var raw = String(phase || '').trim();
    var key = UP_PHASE_KEYS[raw.toLowerCase()];
    if (key) return t(key);
    if (detail) return tSrc(detail) || detail;
    return raw || t('update.stagePreparing');
  }

  // 错误码 → 文案。后端把失败拆成 code（语言中立）+ detail（中文），界面优先按
  // code 翻译；查不到这条码（旧后端 / 新加的码）才退回 detail。
  // 码认不出来时绝不能把码名印给用户。
  function updateCodeText(code, fallback, version) {
    var raw = String(code || '').trim();
    if (raw) {
      var key = 'update.code.' + raw;
      var text = t(key);
      if (text && text !== key) return t(key, { v: version || '' });
    }
    return localizedSource(fallback || '', 'update.phaseFailed') || t('update.phaseFailed');
  }
  // 升级遮罩的各个函数按「下载中 / 无总量可测」两种形态切换：
  // 前者显示进度条 + 大小 + 百分比，后者把同一块空间留给一句「准备中…」。
  // 两张子块高度合计固定，所以切换阶段时弹窗不变高矮。

  function paintUpStage(text) {
    var stage = $("#upStage");
    if (stage) stage.textContent = text || t("update.stagePreparing");
  }

  // shape: "track" 有可测总量，显示进度条；"ready" 没有，只显示一句状态。
  function paintUpShape(shape) {
    var track = $("#upProgTrack");
    var ready = $("#upProgReady");
    if (track) track.hidden = shape !== "track";
    if (ready) ready.hidden = shape === "track";
  }

  // 遮罩上的旋转图标：SVG 由 JS 注入，样式里靠 .upspin svg 控制尺寸与旋转。
  // 只写一个空的 span 的话，图标不会出现 —— 遮罩上看不到任何进行中的提示。
  var UP_SPIN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M20 11A8 8 0 0 0 6.3 6.3L4 8.5"/><path d="M4 4v4.5h4.5"/>' +
    '<path d="M4 13a8 8 0 0 0 13.7 4.7L20 15.5"/><path d="M20 20v-4.5h-4.5"/></svg>';

  function openUpOverlay(title) {
    var overlay = $("#upOverlay");
    if (!overlay) return;
    overlay.hidden = false;
    var spin = $("#upSpin");
    if (spin) {
      spin.classList.remove("done");
      if (!spin.querySelector("svg")) spin.innerHTML = UP_SPIN_ICON;
    }
    var reload = $("#upReload");
    if (reload) reload.hidden = true;
    var keep = $("#upKeep");
    if (keep) keep.hidden = false;
    var titleNode = $("#upTitle");
    if (titleNode) titleNode.textContent = title || t("update.upgrading");
    var fill = $("#upProgFill");
    if (fill) fill.style.width = "0%";
    var pct = $("#upProgPct");
    if (pct) pct.textContent = "";
    var bytes = $("#upProgBytes");
    if (bytes) bytes.textContent = "";
    paintUpStage(t("update.stagePreparing"));
    paintUpShape("ready");
    state.update.maxPct = 0;
    state.update.done = false;
    state.update.phase = "";
  }

  function closeUpOverlay() {
    var overlay = $("#upOverlay");
    if (overlay) overlay.hidden = true;
  }

  // 进度区只有两种形态，切换依据是「当前这一阶段有没有可测总量」：
  //   * downloading 且拿到了 Content-Length → 进度条 + 真实字节 + 百分比；
  //   * 其余一切（检查 / 安装 / 重启服务 / 无总量下载）→ 一句「准备中…」。
  // 下载结束后的安装阶段不再显示百分比：那一段本来就无处可测，留着满格
  // 进度条只是让人以为还有进度可看。成功的最后一帧由 finishUpgrade 单独画，
  // 那里保留真实总量（例如 9.00 MB / 9.00 MB），绝不塞 100/100。
  /* 阶段只允许前进。服务端进度是瞬时快照，晚到的旧快照会把阶段推回去；
     一旦回退，进度区会从「正在下载」跳回「准备中」，看起来像卡住。 */
  var UP_PHASE_ORDER = { checking: 0, downloading: 1, verifying: 2, installing: 3 };

  function paintUpProgress(prog) {
    if (!prog) return;
    var phase = String(prog.phase || "").toLowerCase();
    var attempt = typeof prog.attempt === 'number' ? prog.attempt : 0;
    /* 单调性只在同一轮尝试内成立：attempt 变了必须整体重置，否则上一轮停在
       installing、这一轮从 checking 开始会被判成后退而永远丢弃。 */
    if (attempt !== state.update.monoAttempt) {
      state.update.monoAttempt = attempt;
      state.update.monoPhase = '';
      state.update.maxPct = 0;
    }
    var prevRank = UP_PHASE_ORDER[state.update.monoPhase];
    var nextRank = UP_PHASE_ORDER[phase];
    if (prevRank !== undefined && nextRank !== undefined && nextRank < prevRank) {
      return;
    }
    if (nextRank !== undefined) state.update.monoPhase = phase;
    paintUpStage(upPhaseText(prog.phase, prog.detail));
    state.update.phase = prog.phase || "";

    var done = Number(prog.done) || 0;
    var total = Number(prog.total) || 0;
    var serverPct = Number(prog.percent);
    if (isNaN(serverPct)) serverPct = 0;

    if (phase === "downloading" && total > 0) {
      paintUpShape("track");
      var pct = Math.min(100, Math.floor((done / total) * 100));
      pct = Math.max(pct, Math.min(100, serverPct));
      // 服务端是瞬时快照，网速快时两次轮询能差几十个百分点；显示值只增不减。
      if (pct > state.update.maxPct) state.update.maxPct = pct;
      var fill = $("#upProgFill");
      if (fill) fill.style.width = state.update.maxPct + "%";
      var pctLabel = $("#upProgPct");
      if (pctLabel) pctLabel.textContent = state.update.maxPct + "%";
      var bytesLabel = $("#upProgBytes");
      if (bytesLabel) {
        bytesLabel.textContent = t("update.bytes", { done: fmtSize(done), total: fmtSize(total) });
      }
      return;
    }

    paintUpShape("ready");
    // 从「下载中」切过来时百分比与字节都要清空：留着一个上一阶段的数字会让人
    // 以为安装阶段也有进度可看。
    var clearPct = $("#upProgPct");
    if (clearPct) clearPct.textContent = "";
    var clearBytes = $("#upProgBytes");
    if (clearBytes) clearBytes.textContent = "";
    /* 不确定态那条不再写文字：它是「看不出进度」的表达，上方 .upstage 已经在
       说当前动作，再塞一句「准备中…」只会自相矛盾。只补一个 aria-label 给
       读屏软件 —— 视觉上是动画，语义上仍要能听懂在做什么。 */
    var ready = $("#upProgReady");
    if (ready) {
      var label = prog.detail ? localizedSource(prog.detail, "update.stagePreparing")
                              : t("update.stagePreparing");
      ready.setAttribute("aria-label", label);
    }
  }


  function stopUpdatePoll() {
    if (state.update.poll) {
      clearInterval(state.update.poll);
      state.update.poll = null;
    }
  }

  // 升级最多等多久。装一次是「停服务 → 卸载 → 装 → 启动」，
  // fnOS 的 install-local 与 appcenter-cli start 各要十几秒到一分钟，
  // 实测整轮 60~150 秒。原先按「连续失败 180 次 × 400ms = 72 秒」判定超时，
  // 慢一点的机器必然在面板还没回来时就放弃 —— 界面停在那里不动，
  // 只有「立即重新加载」能救，看起来就是「不能自动重载」。
  // 改成按时间预算：10 分钟内一直等，期间接口失败全部当作「面板暂时不在」。
  var UPDATE_WAIT_MS = 10 * 60 * 1000;

  // 装完的判据：面板版本号变了（升级过程中服务会停止，接口连续失败属正常）。
  function pollUpdateProgress() {
    var deadline = Date.now() + UPDATE_WAIT_MS;
    stopUpdatePoll();
    state.update.poll = setInterval(function () {
      if (Date.now() > deadline) {
        stopUpdatePoll();
        finishUpgrade(false, null, 'timeout');
        return;
      }
      api('update/progress').then(function (prog) {
        paintUpProgress(prog);
        /* 安装日志尾部每次都收下，但只在失败时展示（看 state.update.error）。
           下载/校验阶段文件里还是上一轮的记录，收下不会被显示出来。 */
        if (prog && typeof prog.log === 'string') state.update.installLog = prog.log;
        if (prog && typeof prog.attempt === 'number') {
          state.update.attempt = prog.attempt;
        }
        if (prog && typeof prog.rollback === 'boolean') {
          state.update.rollback = prog.rollback;
        }
        var phase = String((prog && prog.phase) || '').toLowerCase();
        if (phase === 'failed' || phase === 'error') {
          // 服务端的失败是终态，不会自己回到 idle。重试后的头几百毫秒读到的
          // 还是上一轮的死信：编号没超过基线就说明它不属于本轮，接着轮询等
          // 新一轮把阶段推下去 —— 否则弹窗会当场关闭、报上次的原因，而这次的
          // 下载其实正在后台跑。
          if (prog && typeof prog.attempt === 'number' &&
              prog.attempt <= state.update.ignoreAttempt) {
            return;
          }
          stopUpdatePoll();
          finishUpgrade(false, prog, 'failed');
          return;
        }
        // 收尾判据有两级，缺一不可：
        //
        // 1) 安装脚本在日志里自己确认「=== 已升级到 X ===」。这是硬证据，
        //    不依赖版本号怎么报。只看版本号会踩到一个真实的坑：版本号在
        //    manifest 与 server.py 的 APP_VERSION 两处维护，历史上出现过只改
        //    一处就发出去的包 —— 装完之后新面板仍然自报旧版本，界面于是永远
        //    等不到「版本变了」，遮罩挂到 10 分钟超时，看起来就是「更新完卡住」。
        // 2) 版本号变了（progress 或 meta 任一处）。作为兜底：老版本的脚本
        //    日志里可能没有这句话。
        var outcomeNow = String((prog && prog.outcome) || '');
        // 只有「本轮已经不在下载/安装中」时，日志里的成功结论才算数。
        // 否则那是上一轮留下的尾巴：新一轮刚起步就被判成成功，界面会立刻
        // 刷新，正好撞上面板停服的窗口，页面卡在遮罩里刷新不出来。
        if (outcomeNow === 'succeeded' && phase === 'idle') {
          stopUpdatePoll();
          try { sessionStorage.removeItem('f2b-upgrading'); } catch (e) { /* ignore */ }
          // 版本号以 meta 为准（progress 那一帧可能还是旧进程的快照）；
          // 拿不到就退回进度里的，再拿不到就不写版本号，别编一个。
          return api('meta').then(function (meta) {
            var v = (meta && meta.app && meta.app.version) || (prog && prog.current) || '';
            finishUpgrade(true, { current: v });
          }).catch(function () {
            finishUpgrade(true, { current: (prog && prog.current) || '' });
          });
        }
        // progress 里就带 current（已装版本），先用它判，取不到再问 meta
        if (state.update.before && prog && prog.current &&
            String(prog.current) !== state.update.before) {
          stopUpdatePoll();
          finishUpgrade(true, prog);
          return null;
        }
        return api('meta').then(function (meta) {
          var version = (meta && meta.app && meta.app.version) || '';
          if (state.update.before && version && version !== state.update.before) {
            stopUpdatePoll();
            // 用 meta 报的新版本号收尾：progress 那一帧可能还是旧进程留下的
            // 快照，直接用它会把「已更新到 v旧版本」写给用户看。
            finishUpgrade(true, { current: version });
          }
        }).catch(function () { /* 升级中 meta 也可能短暂失败 */ });
      }).catch(function () {
        // 升级期间服务会重启，接口连续失败是正常过程 ——
        // 只要还在时间预算内就继续等它回来，不再按次数提前放弃。
      });
      // 400ms：安装包不到 1 MB，千兆内网一秒内就下完，
      // 间隔拉长只能抓到一两个中间值，进度条看起来像「直接跳到 100%」。
    }, 400);
  }
  // 把失败原因同时放到设置页那一行和内容区顶部的失败条上。
  // 两处同一句话：用户可能已经离开设置页，那条失败条是唯一还看得见的地方。
  function setUpdateFailure(text) {
    state.update.error = text;
    state.update.failText = text;
    paintUpdateFail();
  }

  function clearUpdateFailure() {
    state.update.error = "";
    state.update.failText = "";
    paintUpdateFail();
  }

  // 装完后的收尾。
  //
  // 原实现只有一条路：探到面板回来了就 location.reload()。生产机上踩到的是
  // 中间那段空档 —— 探测成功、reload 却没生效（手机 App 的 webview 会静默
  // 拦下它：不报错、不跳转，try/catch 也兜不住），而「立即重新加载」按钮只在
  // 探测**失败**时才放出来。于是既没刷新，也没有按钮，遮罩一直停在
  // 「已更新到 vX，正在刷新…」。
  //
  // 改法：探到面板回来就先原地收尾 —— 收起遮罩、把数据换成新进程的。
  // 这一步全是普通接口调用，不依赖任何浏览器跳转能力，一定能做到。
  // 然后才尝试 reload，成不成都不影响结果。
  function reloadWhenBack(attempt) {
    var n = Number(attempt) || 0;
    /* 每次探测给 3 秒上限：面板还在重启时连接可能一直挂着不返回，
       没有上限就永远走不到下面的 catch，「立即重新加载」也出不来。 */
    api('meta', { timeout: 3000 }).then(function (meta) {
      /* 先把刚探到的 meta 收下：state.meta 还是升级前那份快照，
         直接拿它比版本号会得出「没变」，完成提示就永远不出现。 */
      if (meta && meta.app) state.meta = meta;
      settleInPlace();
      try { location.reload(); } catch (e) { /* 被拦就当它没发生，遮罩已经收了 */ }
    }).catch(function () {
      // 等太久就把「立即重新加载」放出来：万一浏览器已经停在断网错误页上，
      // 自动重试是回不来的，用户至少有一个按钮可以自己再试一次。
      if (n >= 4) {
        var btn = $("#upReload");
        if (btn) btn.hidden = false;
      }
      // 100 × 800ms ≈ 80 秒：够覆盖「卸载 + 安装 + 首次启动」。
      if (n >= 100) { try { location.reload(); } catch (e) { /* ignore */ } return; }
      setTimeout(function () { reloadWhenBack(n + 1); }, 800);
    });
  }

  /* 刷新页面被拦时的兜底：收起遮罩、把当前视图的数据重新拉一遍。
     这两件事不依赖浏览器跳转能力，刷新成不成都能让用户看到新版本。 */
  function settleInPlace() {
    var before = state.update.before || '';
    var now = (state.meta && state.meta.app && state.meta.app.version) || '';
    stopUpdatePoll();
    closeUpOverlay();
    try { sessionStorage.removeItem('f2b-upgrading'); } catch (e) { /* ignore */ }
    if (now && now !== before) {
      toast(t('update.done', { v: now }), 'ok');
    }
    refresh(false);
  }

  // mode: "ok" 装完 / "failed" 后端明确报错 / "timeout" 我们等不到了（不代表升级失败）
  function finishUpgrade(ok, prog, mode) {
    var kind = ok ? "ok" : (mode || "failed");
    state.update.done = true;
    var spin = $("#upSpin");
    if (spin && ok) spin.classList.add("done");
    if (ok) {
      // 成功帧沿用当前进度形态，不强行画 100%：那两个计数器是字节数，
      // 塞 100/100 会渲染成「100 B / 100 B」。安装阶段 total 已清零，
      // 所以这里保持「准备中…」，只把阶段文字换成完成结论。
      paintUpStage(t("update.done", { v: (prog && prog.current) || "" }));
    } else if (kind === "timeout") {
      paintUpStage(t("update.pollTimeout"));
    } else {
      paintUpStage(t("update.phaseFailed"));
    }
    if (ok) {
      try { sessionStorage.removeItem('f2b-upgrading'); } catch (e) { /* ignore */ }
      clearUpdateFailure();
      // 遮罩上那行已经写了完成结论，这里不再另弹右下角提示，免得同一句话说两遍。
      reloadWhenBack(0);
    } else if (kind === "timeout") {
      // 等不到了不代表升级失败。脚本是分离执行的，它到底成没成、回滚了没有，
      // 只有 install.log 的最后几行知道 —— prog.outcome 由后端从日志里认出来。
      var outcome = String((prog && prog.outcome) || "");
      try { sessionStorage.removeItem('f2b-upgrading'); } catch (e) { /* ignore */ }
      if (outcome === "succeeded") {
        // 超时前最后一刻脚本其实已经报告成功了。这种情况往往是版本号没变
        // （包内版本与 manifest 不一致），等不到「版本变了」这个信号，但升级
        // 确实完成了 —— 不能报成超时让人去应用中心再查一遍。
        // 按正常成功收尾：遮罩留着写完成结论，不另弹右下角提示。
        var okV = (prog && prog.current) || '';
        paintUpStage(t("update.done", { v: okV }));
        var okSpin = $("#upSpin");
        if (okSpin) okSpin.classList.add("done");
        clearUpdateFailure();
        reloadWhenBack(0);
        return;
      }
      // 失败/超时一律把遮罩收起：遮罩是「正在升级」的表达，升级已经不在了
      // 还挂着它，用户会以为还在跑。原因交给页面顶部的失败条。
      closeUpOverlay();
      var text = outcome === "rolledBack"
        ? t("update.installFailDetail", { v: t("update.rolledBack") })
        : (outcome === "noRollback"
          ? t("update.installFailDetail", { v: t("update.noRollbackNotice") })
          : t("update.pollTimeout"));
      setUpdateFailure(text);
      toast(text, "warn", 9000);
    } else {
      // 后端明确报失败：没有升级在跑，别让下次刷新还弹「正在升级」
      closeUpOverlay();
      try { sessionStorage.removeItem('f2b-upgrading'); } catch (e) { /* ignore */ }
      setUpdateFailure(t("update.installFailDetail", {
        v: updateCodeText(prog && prog.code, prog && (prog.detail || prog.error))
      }));
      toast(state.update.error, "err", 9000);
    }
    // 失败/超时都要把这一行画到设置页上，不用等用户再点一次检查
    if (!ok && inSettingsTab('update')) renderSettings();
  }

  /* 保存更新代理。clearOnly=true 时清空（取消代理）。
     后端会把地址收敛（补 http://、丢掉不支持的协议），所以保存后用返回值更新
     state.prefs 并重绘 —— 让输入框显示的是真正生效的值，而不是用户敲的那串。 */
  function saveUpdateProxy(clearOnly) {
    var input = $('#upProxyInput');
    var value = clearOnly ? '' : String((input && input.value) || '').trim();
    var prefs = Object.assign({}, state.prefs || {}, { updateProxy: value });
    api('prefs', { method: 'PUT', body: { prefs: prefs } }).then(function (data) {
      state.prefs = (data && data.prefs) || prefs;
      var applied = String(state.prefs.updateProxy || '');
      if (value && !applied) {
        /* 填了不支持的协议（比如 socks://）会被收敛成空串。必须说出来，
           否则用户以为代理生效了，实际还在直连。 */
        toast(t('update.proxyUnsupported'), 'err');
      } else {
        toast(t(applied ? 'update.proxySaved' : 'update.proxyCleared'));
      }
      render();
    }).catch(function (e) {
      toast(String((e && e.message) || e), 'err');
    });
  }

  /* 保存 GitHub Token。与代理同样的做法：后端会 trim，用返回值回填输入框。 */
  function saveUpdateToken(clearOnly) {
    var input = $('#upTokenInput');
    var value = clearOnly ? '' : String((input && input.value) || '').trim();
    var prefs = Object.assign({}, state.prefs || {}, { updateToken: value });
    api('prefs', { method: 'PUT', body: { prefs: prefs } }).then(function (data) {
      state.prefs = (data && data.prefs) || prefs;
      var applied = String(state.prefs.updateToken || '');
      toast(t(applied ? 'update.tokenSaved' : 'update.tokenCleared'));
      // token 变了，缓存的版本信息里的配额也该重算 —— 强制查一次
      return checkUpdate(true);
    }).catch(function (e) {
      /* 后端拒绝保存时会回一个语言中立的码；直接显示码用户看不懂，
         显示中文又没法跟着界面语言走。按码翻译一次，认不出来才回落原文。 */
      var msg = String((e && e.message) || e);
      toast(msg === 'tokenInvalid' ? t('update.tokenInvalid') : msg, 'err');
    });
  }

  function startUpgrade(button) {    var info = updateInfo() || {};
    var target = info.latest || "";
    // 升级用站内模态确认：window.confirm 是同步阻塞的，
    // 遮罩起来以后它会把轮询一起卡住，看起来像升级卡死。
    askConfirm(t("update.installConfirm", { v: target || "—" }), {
      title: t("update.install"),
      ok: t("update.install")
    }).then(function (ok) {
      if (ok) runUpgrade(target, button);
    });
  }

  /* 开一轮升级。
     两件事的先后顺序决定了整个流程能不能被看懂：
     1) 先单独读一次 status 记下基线编号 —— 页面刚打开时内存里没有任何编号，
        而安装请求的返回值要等这次尝试结束才回来，靠它当基线已经太晚（那时
        弹窗早就被上一轮的失败关掉了）。
     2) 轮询先起来，再发安装请求 —— 后端在这个请求里同步做完版本确认与下载，
        await 会一直挂到结束，等它返回才转向询的话，整个下载阶段零进度。 */
  function runUpgrade(target, button) {
    state.update.before = (state.meta && state.meta.app && state.meta.app.version) || "";
    clearUpdateFailure();
    // 升级期间页面可能被用户手动刷新（或者浏览器崩溃后恢复）。
    // 把「正在升级 + 升级前版本」留在 sessionStorage 里，重新载入时
    // 能自动接着轮询，而不是留一个没有任何提示的面板。
    try {
      sessionStorage.setItem('f2b-upgrading', state.update.before || '');
    } catch (e) { /* 隐私模式下写不进去就算了 */ }
    // 基线取「内存里已知的编号」；随后用一次 status 把它更新成服务端当前值。
    state.update.ignoreAttempt = Number(state.update.attempt) || 0;
    openUpOverlay(target ? t("update.installingTitle", { v: target }) : t("update.upgrading"));
    // 先显示「检查中…」而不是「正在下载」：安装请求的第一步是确认版本信息，
    // 这段时间一个字节都还没到，写「正在下载」就是假装有进度。
    paintUpStage(t("update.stageChecking"));
    if (button) busy(button, true);
    api("update/progress").then(function (base) {
      if (base && typeof base.attempt === 'number') {
        state.update.ignoreAttempt = base.attempt;
        state.update.attempt = base.attempt;
      }
    }).catch(function () { /* 读不到就沿用内存里的值 */ }).then(function () {
      pollUpdateProgress();
      return api("update/install", { method: "POST", body: {} });
    })
      .then(function (data) {
        // 后端没起来（缺安装包、权限不足、已在升级）会直接回 ok:false，
        // 别让轮询空转到超时。
        if (data && data.ok === false) {
          stopUpdatePoll();
          closeUpOverlay();
          var code = data.code || (data.error === "busy" ? "busy" : "");
          if (code === "busy") {
            toast(t("update.installBlocked"), "warn", 5000);
            return;
          }
          setUpdateFailure(t("update.installFailDetail", {
            v: updateCodeText(code, data.detail || data.error, data.version)
          }));
          toast(state.update.error, "err", 9000);
          if (inSettingsTab('update')) renderSettings();
          return;
        }
        // 认领本轮的编号：之后读到的、编号更大的失败才属于这一轮。
        if (data && typeof data.attempt === 'number' && data.attempt > 0) {
          state.update.attempt = data.attempt;
        }
        if (data && typeof data.rollback === 'boolean') state.update.rollback = data.rollback;
        /* 不解安装响应里的 phase 来画进度：那是后端刚置成 downloading 的一帧
           快照，done/total 还是 0（installer.install() 的返回体根本没有这两个
           字段）。拿它绘制会把正在走的进度条打回「准备中」，紧接着就是
           20 秒停机窗口 —— 用户看到的是一个冻住的遮罩。进度只认轮询。 */
      })
      .catch(function (err) {
        // 后端把「已在升级 / 没有可用更新」这类拒绝放在 4xx 里，code 挂在错误
        // 对象上。先按 code 翻译，再决定要不要关遮罩。
        var payload = (err && err.payload) || {};
        var code = (err && err.code) || payload.code || "";
        if (code === "busy") {
          stopUpdatePoll();
          closeUpOverlay();
          toast(t("update.installBlocked"), "warn", 5000);
          if (button) busy(button, false);
          return;
        }
        if (code) {
          // 有码 = 服务端明确拒绝了这次升级（已最新 / 无包 / 下载失败…）。
          // 这种失败不需要再等，直接收掉遮罩并把原因摆出来。
          stopUpdatePoll();
          closeUpOverlay();
          setUpdateFailure(t("update.installFailDetail", {
            v: updateCodeText(code, payload.error, payload.latest)
          }));
          toast(state.update.error, "err", 9000);
          if (inSettingsTab('update')) renderSettings();
          if (button) busy(button, false);
          return;
        }
        if (err && err.status === 409) {
          stopUpdatePoll();
          closeUpOverlay();
          toast(t("update.installBlocked"), "warn");
        } else {
          // 升级期间服务会重启，首个请求失败是常态，留着轮询等它回来。
          // 这一条不进 state.update.error —— 它不是「升级失败」，只是请求没发出去。
          toast(localizeErr(err, "update.openFailed"), "warn", 6000);
        }
      })
      .finally(function () { if (button) busy(button, false); });
  }



  function onUpdateTick() {
    if (document.hidden) return;
    if (!updateCheckDue()) return;
    checkUpdate(false);
  }

  /* -------------------------------------------------------------- 日志 */

  var logTimer = null;
  // 日志区定高的 resize 监听：换页要摘掉，否则离开日志页后每次转屏
  // 都会白跑一次（查不到卡片就直接返回，但监听器会一直挂着）
  var logFitHandler = null;

  function stopLogFit() {
    if (logFitHandler) {
      window.removeEventListener('resize', logFitHandler);
      logFitHandler = null;
    }
  }

  function stopLogTimer() {
    if (logTimer) { clearInterval(logTimer); logTimer = null; }
  }

  function loadLogs() {
    var params = 'logs?lines=' + encodeURIComponent(state.logOpts.lines);
    if (state.logOpts.keyword) params += '&keyword=' + encodeURIComponent(state.logOpts.keyword);
    return api(params).then(function (data) { state.logs = data; });
  }

  /* 日志级别：fail2ban.log 每行形如
     「2026-11-06 00:07:12,345 fail2ban.actions [123]: NOTICE [sshd] Ban 1.2.3.4」。
     归类只看级别词与动作词，不解析时间戳 —— 时间戳在这里只用于显示。 */
  var LOG_LEVELS = ['all', 'ban', 'unban', 'found', 'warn', 'error'];

  function logLevelLabel(id) {
    var map = {
      all: t('log.levelAll'), ban: t('log.levelBan'), unban: t('log.levelUnban'),
      found: t('log.levelFound'), warn: t('log.levelWarn'), error: t('log.levelError')
    };
    return map[id] || id;
  }

  function logLevelOf(line) {
    if (/\bERROR\b|\bCRITICAL\b/.test(line)) return 'error';
    if (/\bUnban\b/.test(line)) return 'unban';
    if (/\bBan\b/.test(line)) return 'ban';
    if (/\bWARNING\b/.test(line)) return 'warn';
    if (/\bFound\b/.test(line)) return 'found';
    return 'all';
  }

  /* 一行日志拆成「时间戳 + 消息」。前缀是固定的
     「YYYY-MM-DD HH:MM:SS,mmm 」，拆不出来时整行当消息、时间留空。

     fail2ban 会把整条内部命令（连同里面的换行）原样写进日志，
     于是一条记录里可能嵌着几十行、上万字符 —— 直接按一个 .logline 渲染，
     会变成一整片挤在卡片里的等宽长文本，完全看不出是一条记录。
     这里只取首行做「摘要」，其余内容折叠起来，展开按钮才显示全文。 */
  function splitLogLine(line) {
    var match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(line);
    if (!match) return { date: '', time: '', message: line };
    return {
      date: match[1],
      time: match[2],
      message: line.slice(match[0].length).replace(/^[,.]\d+\s+/, '').trim()
    };
  }

  // 单行日志的摘要长度上限：超出部分收起，避免一条记录占满整屏
  var LOG_SUMMARY_MAX = 260;

  // 只命中当前级别筛选的行；「全部」不做过滤。
  // 返回时倒序：日志文件是从旧到新追加的，界面把最新的放在最上面，
  // 一眼就能看到刚刚发生了什么，不用滚到底。
  function visibleLogLines() {
    var data = state.logs;
    if (!data || !data.lines) return [];
    var level = state.logOpts.level;
    var picked = (!level || level === 'all')
      ? data.lines.slice()
      : data.lines.filter(function (line) { return logLevelOf(line) === level; });
    return picked.reverse();
  }

  // 级别 → 行样式类：与列表配色一一对应（封禁红、解封绿、失败琥珀）
  function logRowClass(level) {
    if (level === 'ban' || level === 'error') return 'err';
    if (level === 'unban') return 'ok';
    if (level === 'found' || level === 'warn') return 'warn';
    return '';
  }

  /* 展开状态按「日期+时间+消息前 40 字」记，不按行号：
     日志每 5 秒自动刷新一次，行号会整体前移，按行号记会让展开状态
     挂到别的行上去。用内容前缀做键，刷新后同一行仍是展开的。 */
  var expandedLogs = {};

  function logKey(parts) {
    return parts.date + ' ' + parts.time + ' ' + parts.message.slice(0, 40);
  }

  function logLineHtml(line) {
    var level = logLevelOf(line);
    var parts = splitLogLine(line);
    var message = parts.message;
    var truncated = message.length > LOG_SUMMARY_MAX;
    var key = truncated ? logKey(parts) : '';
    var isOpen = !!(truncated && expandedLogs[key]);
    var shown = truncated && !isOpen
      ? message.slice(0, LOG_SUMMARY_MAX) + '…'
      : message;
    return '<div class="logline ' + logRowClass(level) + '">' +
      '<span class="t"><span class="d">' + esc(parts.date) + '</span>' +
      '<span class="h">' + esc(parts.time) + '</span></span>' +
      '<span class="m">' + esc(shown) +
      (truncated
        // 全文同时放在 title：不点也能悬停读完；点了就地展开/收起。
        ? '<button type="button" class="log-more" title="' + esc(message) + '"' +
          ' data-act="log-more" data-log-key="' + esc(key) + '">' +
          t(isOpen ? 'log.collapse' : 'log.expand') + '</button>'
        : '') +
      '</span></div>';
  }

  // 日志区固定露出最新的若干条，更早的在卡片内滚。
  // 高度不能写死在 CSS 里：一条记录在桌面占一行、在窄屏占两行，
  // 消息本身换行与否也差一行，写死像素数就会出现「一会儿 8 条一会儿 12 条」。
  // 这里清掉上限、按前 N 行的实测高度重新定高，两种版式都对得上。
  // 桌面端一屏放得下 15 行（1440×900 下卡片顶部约 120px，15 行约 455px）；
  // 手机端一行折成两行占 75px，同样条数要 1100px 以上，屏幕装不下，
  // 所以窄屏仍按 10 条算，再交给下面的可视高度收口。
  var LOG_ROWS_WIDE = 15;
  var LOG_ROWS_NARROW = 10;
  // 卡片底下留出的余量：最后一条不贴着屏幕底边
  var LOG_VIEW_GUTTER = 14;

  function logVisibleRows() {
    // 与 CSS 的 720px 断点保持一致：那条断点里日志行才改成上下两行
    return window.matchMedia && window.matchMedia('(max-width: 720px)').matches
      ? LOG_ROWS_NARROW : LOG_ROWS_WIDE;
  }

  function fitLogView(box) {
    if (!box) return;
    // 先撤掉上一次的上限：内容还被压着的话，量出来的行高是被截断后的
    box.style.maxHeight = 'none';
    var rows = box.querySelectorAll('.logline');
    var visible = logVisibleRows();
    if (rows.length <= visible) return;   // 不够这么多条就整块摊开，不出滚动条

    var boxTop = box.getBoundingClientRect().top;
    // 第 N 条的底边减卡片顶边 = 上内边距 + 这 N 行的实际高度。
    // 卡片自己有上下 16px 内边距（.log-view 的 padding），max-height 按
    // border-box 算，如果不把下内边距加回来，最后一行会被那 16px 挤出去 ——
    // 桌面端 15 行会变成「14 行 + 半截第 15 行」。
    // 只算「卡片顶边到第 N 条底边」：这段里已经含了卡片的上内边距。
    // 下方的留白不参与计算 —— 它是内容（末行的 margin-bottom），
    // 加进来会让可视区多出一段，正好露出第 N+1 行的一条边。
    var nth = Math.ceil(rows[visible - 1].getBoundingClientRect().bottom - boxTop);
    // 这么多行不一定放得下：窄屏一条记录占两行，10 条能有 750px，比剩下的屏幕还高。
    // 这时按剩余可视高度收 —— 宁可少露一两条，也不让日志卡把页面顶出整页滚动
    // （页面滚动 + 卡片内滚动两层叠在一起，翻起来会互相抢手势）。
    var room = Math.floor(window.innerHeight - boxTop - LOG_VIEW_GUTTER);
    var target = Math.max(120, Math.min(nth, room));
    box.style.maxHeight = target + 'px';

    // 页脚留白、卡片间距这些不好在脚本里一项项算，直接量页面实际溢出多少再收回来。
    // 只收不涨：本来就没溢出（桌面）时这一步碰都不碰，15 行保持原样。
    var sc = contentScroller();
    var over = sc ? sc.scrollHeight - sc.clientHeight : 0;
    if (over > 0) target = Math.max(120, target - over - 2);

    // 收完的高度多半落在某一行中间，露出半截记录比少露一条更难看。
    // 最后一步对齐到整行边界：只保留完整装得下的行。
    box.style.maxHeight = snapToRow(rows, boxTop, target) + 'px';
  }

  // 把高度上限收成「能完整放下的最后一行」的底边，不切半行。
  // 行高是 30.2px 这类小数，界面上取不到整像素：向下取整会把最后一行压掉
  // 不到 1px（第 15 行量出来只有 29.4/30.2，看着总像差一点），所以向上取整。
  // 多出的不到 1px 落在下一行的上内边距里 —— 那里没有文字也没有分隔线，
  // 只有卡片底色，看不出来。
  // limit 连第一行都放不下时原样返回，交给上层的最小值兜底。
  function snapToRow(rows, boxTop, limit) {
    var fit = 0;
    var cap = Math.max(LOG_ROWS_WIDE, LOG_ROWS_NARROW);
    for (var i = 0; i < rows.length && i < cap; i++) {
      var bottom = Math.ceil(rows[i].getBoundingClientRect().bottom - boxTop);
      if (bottom > limit) break;
      fit = bottom;
    }
    return fit || Math.max(120, limit);
  }

  // resetScroll：筛选条件变了就回到顶部 —— 那是一次全新的查询，
  // 沿用上一次的滚动位置会落在毫不相干的地方。自动刷新不走这条路。
  function renderLogs(resetScroll) {
    var host = $('#view');
    var data = state.logs;
    var rows = visibleLogLines();

    // 工具栏只有一条：左边按级别筛选，右边依次是关键字、行数、导出、刷新、自动刷新。
    // 这四项原先挂在页面底部，翻日志时视线要来回跳；越靠右越接近「重新取一次」，
    // 所以刷新与自动刷新挨在一起，参数类的关键字与行数排在它们左边。
    var html = '<div class="toolbar log-bar">' +
      '<div class="seg" id="logLevelSeg">' +
      LOG_LEVELS.map(function (id) {
        return '<button type="button" data-act="log-level" data-level="' + esc(id) + '"' +
          (state.logOpts.level === id ? ' class="on"' : '') + '>' +
          esc(logLevelLabel(id)) + '</button>';
      }).join('') +
      '</div>' +
      // 右侧这五个控件包成一组：窗口窄到放不下时整组一起换行，
      // 而不是让最后两个按钮单独掉下去、与上面的控件错位
      '<div class="log-tools">' +
      '<input type="text" id="logKeyword" class="log-search" placeholder="' +
        esc(t('log.keywordPlaceholder')) + '" value="' + esc(state.logOpts.keyword) + '">' +
      '<select id="logLines" class="log-lines">' +
      [100, 200, 400, 800, 2000].map(function (n) {
        return option(n, t('log.lineCount', { n: n }), state.logOpts.lines);
      }).join('') + '</select>' +
      '<button class="btn sm" data-act="logs-export">' + t('common.export') + '</button>' +
      '<button class="btn sm" data-act="logs-refresh">' + t('common.refresh') + '</button>' +
      '<label class="log-auto"><input type="checkbox" id="logAuto"' +
        (state.logOpts.auto ? ' checked' : '') + '><span>' +
        esc(t('log.autoRefreshShort')) + '</span></label>' +
      '</div>' +
      '</div>';

    // 重绘前记住滚动位置：自动刷新每 5 秒整块重绘一次，归零会让正在读的位置跳走。
    // 新的行出现在最上面，所以除了 scrollTop 还要记住总高度 —— 顶进来几行，
    // 原来的内容就往下挪多少，按差值补回去才停在原处。
    var prevBox = $('.card.flush', host);
    var keepTop = (prevBox && !resetScroll) ? prevBox.scrollTop : 0;
    var keepHeight = (prevBox && !resetScroll) ? prevBox.scrollHeight : 0;

    // 高度上限由 .log-view 定（10 行）；超出的滚动画布由卡片自己承担
    html += '<div class="card flush log-view">';
    if (!data) {
      html += '<div class="empty">' + t('fnk.loadingInline') + '</div>';
    } else if (data.error) {
      html += '<div class="empty">' + esc(data.error) + '</div>';
    } else if (!data.lines.length) {
      html += '<div class="empty">' + t('log.noMatch') + '</div>';
    } else if (!rows.length) {
      html += '<div class="empty">' + t('log.noMatch') + '</div>';
    } else {
      html += rows.map(logLineHtml).join('');
    }
    html += '</div>';

    host.innerHTML = html;
    var box = $('.card.flush', host);
    if (box) {
      // 先按新的行高定好可视高度，再补滚动位置：定高会改变 scrollTop 的可取值，
      // 顺序反了会让"补回去"的那一像素数落在被夹住的位置上
      fitLogView(box);
      // 本来就停在最上面：跟着最新的一行走，不往回缩
      if (keepTop <= 4) box.scrollTop = 0;
      // 停在中间：新行顶进来多少就往下让多少，正在读的那几行留在原地
      else if (keepHeight) box.scrollTop = keepTop + (box.scrollHeight - keepHeight);
      // 视口宽度变了（转屏 / 拉窗口），一条记录占一行还是两行就变了，
      // 定好的高度要跟着重算，否则会露出 6 条或 12 条
      if (logFitHandler) {
        window.removeEventListener('resize', logFitHandler);
      }
      logFitHandler = function () {
        var live = $('.card.flush.log-view', $('#view'));
        if (live) fitLogView(live);
      };
      window.addEventListener('resize', logFitHandler);
    }

    if (state.logOpts.auto && !logTimer) {
      logTimer = setInterval(function () {
        if (state.view !== 'logs') { stopLogTimer(); return; }
        loadLogs().then(function () {
          if (state.view === 'logs') renderLogs();
        }).catch(function () { stopLogTimer(); });
      }, 5000);
    }
  }

  /* ------------------------------------------------------- fnknock 联动 */

  // fn-knock（敲门）自带「通用黑名单」，本页面把 fail2ban 的封禁/解封同步过去，
  // 让经过敲门网关的流量在应用层也被拦下。
  function fnkSettings() {
    return (state.fnknock && state.fnknock.settings) || {};
  }

  function loadFnkBlacklist() {
    var opts = state.fnkOpts;
    var query = 'fnknock/blacklist?page=' + opts.page + '&limit=' + opts.limit +
      '&search=' + encodeURIComponent(opts.search || '');
    return api(query).then(function (data) {
      state.fnkBlacklist = data;
    }).catch(function (err) {
      // 对端未安装 / 未配置时不应影响整页渲染
      state.fnkBlacklist = { error: localizeErr(err, 'err.loadFailed', { detail: err && err.message }), page: opts.page, limit: opts.limit };
    });
  }

  function fnkBlacklistItems() {
    var payload = (state.fnkBlacklist && state.fnkBlacklist.data) || {};
    if (Array.isArray(payload)) return payload;
    return payload.items || payload.list || payload.records || payload.entries || [];
  }

  function renderFnknock() {
    var host = $('#view');
    var data = state.fnknock;
    if (!data) { host.innerHTML = t('fnk.loadingInline'); return; }

    var s = data.settings || {};
    var detected = data.detected || {};
    // 后端偶尔会少带这一个字段（例如请求被截断），这里绝不能因此整页崩掉
    var f2bState = data.fail2ban || {};
    var log = data.log || [];
    var pollInterval = (state.notifications && state.notifications.settings &&
      state.notifications.settings.pollInterval) || 30;

    // 「测试连接 / 保存设置」放到分区标签条的右端：标签条这一行本来右侧就空着，
    // 而这两个动作作用于整页六块，贴着标签条比另起一行更贴合它们的适用范围。
    var html = '';

    if (!detected.installed && !detected.running) {
      html += '<div class="banner danger"><div class="banner-body">' +
        ("<strong>" + t('fnk.notDetectedTitle') + "</strong>") +
        t('fnk.notDetectedBody1') + t('fnk.notDetectedBody2') +
        '</div></div>';
    } else if (detected.installed && !detected.running) {
      html += '<div class="banner"><div class="banner-body">' +
        t('fnk.notRespondingTitle') + t('fnk.noResponseBody') +
        '</div></div>';
    }

    html += fnkWorkbarHtml();
    html += fnkTabHtml(state.fnkTab, data, s, detected, f2bState, log, pollInterval);
    host.innerHTML = html;
  }

  // 与设置页同一套标签条：六块一次只展开一块，窄屏横向滚动。
  // 「测试连接 / 保存设置」留在标签条右侧、但在灰底之外 —— 灰底是「这是一组标签」
  // 的视觉边界，把两个动作包进去，会让人以为它们也属于某个分区。
  function fnkWorkbarHtml() {
    var html = '<div class="fnk-bar-row">' +
      '<div class="workbar fnk-bar" id="fnkWorkbar" role="tablist">';
    FNK_TABS.forEach(function (id) {
      var on = state.fnkTab === id;
      html += '<button type="button" role="tab" data-fnk-tab="' + esc(id) + '"' +
        ' aria-selected="' + (on ? 'true' : 'false') + '"' +
        (on ? ' class="on"' : '') + '>' + esc(fnkTabLabel(id)) + '</button>';
    });
    html += '</div>' +
      '<button type="button" class="btn sm" data-act="fnk-test">' +
      t('common.testConnection') + '</button>' +
      '<button type="button" class="btn sm primary" data-act="fnk-save">' +
      t('common.saveSettings') + '</button>' +
      '</div>';
    return html;
  }

  function fnkTabHtml(tab, data, s, detected, f2bState, log, pollInterval) {
    switch (tab) {
      case 'sync': return fnkSyncPanel(data, s);
      case 'conn': return fnkConnPanel(data, s, detected);
      case 'status': return fnkStatusPanel(data, s, detected, f2bState, pollInterval);
      case 'list': return fnkListPanel();
      case 'log': return fnkLogPanel(log, s);
      default: return fnkModePanel(data, s);
    }
  }

  // ---- 封禁方式：决定 fail2ban 封禁一个 IP 时由谁来执行 ----
  function fnkModePanel(data, s) {
    var ba = data.banaction || {};
    var g = data.gateway || {};
    return '<div class="card">' + cardHead(t('fnk.modeTitle')) +
      switchRowFor('fnk', 'banViaFnknock', t('fnk.enableLabel'), s.banViaFnknock,
        t('fnk.enableHelp1') + t('fnk.enableHelp2') + t('fnk.enableHelp3')) +
      (s.banViaFnknock && !s.keepFirewall
        ? '<div class="merged-hint">' + t('fnk.onlyKnockHint1') + t('fnk.onlyKnockHint2') + '</div>'
        : '') +
      // 高级选项，默认关闭（即只走敲门）
      '<div class="field" id="fnkKeepFirewallWrap"' + (s.banViaFnknock ? '' : ' hidden') + '>' +
      '<div class="switch">' +
      switchToggle('data-toggle-fnk', 'keepFirewall', s.keepFirewall, t('fnk.keepFirewallLabel')) +
      '<span>' + esc(t('fnk.keepFirewallLabel')) + '</span></div>' +
      '<div class="help">' + esc(t('fnk.keepFirewallHelp1')) + esc(t('fnk.keepFirewallHelp2')) + '</div>' +
      '</div>' +
      '<div class="help">' + esc(t('fnk.modulesHint')) + '</div>' +
      '</div>' +

      '<div class="card">' + cardHead(t('fnk.effectiveAction')) +
      '<dl class="kv">' +
      kv(t('fnk.effNow'), '<span class="mono">' +
        esc(ba.effectiveBanaction || t('fnk.inheritedDefault')) + '</span>') +
      kv(t('fnk.inheritedAction'), '<span class="mono">' + esc(ba.inheritedBanaction || '—') + '</span>') +
      // fnk.badgeInstalled / badgeNotInstalled / badgeNotJoined 的词条里自带
      // <span class="badge …">，这里不能再包一层 —— 套两层时外层的类会把内层
      // 的颜色压掉，改了内层也看不出变化。
      kv(t('fnk.actionFile'), ba.actionInstalled
        ? t('fnk.badgeInstalled')
        : t('fnk.badgeNotInstalled')) +
      kv(t('fnk.filterRow'), g.filterInstalled
        ? '<span class="badge ok">' + t('common.installed') + '</span> <span class="mono">' +
          esc(g.filterName) + '.local</span>'
        : t('fnk.badgeNotInstalled')) +
      kv(t('fnk.jailRow'), g.jailInstalled
        ? '<span class="badge ok">' + t('fnk.joined') + '</span> <span class="mono">' +
          esc(g.jailName) + '</span> <span class="hint">' + esc(g.logPath) + '</span>'
        : t('fnk.badgeNotJoined')) +
      kv(t('fnk.ignoreRow'), g.jailInstalled && g.ignoreip
        ? '<span class="mono">' + esc(g.ignoreip) + '</span>'
        : '<span class="badge muted">—</span>') +
      '</dl>' +
      (g.jailInstalled && g.logDirExists === false
        ? '<div class="help warn-text">' + t('fnk.logDirMissingPrefix') + ' <span class="mono">' +
          esc(g.logDir) + '</span> ' + t('fnk.logDirMissingMid') + t('fnk.logDirMissing2') + '</div>'
        : '') +
      (ba.actionInstalled
        ? '<div class="help"><span class="mono">' + esc(ba.actionFile) + '</span></div>'
        : '') +
      '</div>' +

      '<div class="card">' + cardHead(t('fnk.howCardTitle')) +
      '<div class="help help-tight">' + t('fnk.howText') + '</div></div>';
  }

  // ---- 同步：把 fail2ban 的封禁 / 解封镜像进敲门黑名单 ----
  function fnkSyncPanel(data, s) {
    return '<div class="card">' + cardHead(t('fnk.syncTitle')) +
      switchRowFor('fnk', 'enabled', t('fnk.syncEnable'), s.enabled, t('fnk.syncEnableHelp')) +
      switchRowFor('fnk', 'removeOnUnban', t('fnk.removeOnUnban'), s.removeOnUnban,
        t('fnk.removeOnUnbanHelp')) +
      '<div class="field"><label>' + t('fnk.sourceLabel') + '</label><select id="fnkSource">' +
      (data.sources || []).map(function (item) {
        return option(item.value, tSrc(item.label), s.source);
      }).join('') + '</select><div class="help">' + esc(t('fnk.sourceHelpPrefix')) + '</div></div>' +
      '<div class="field"><label>' + t('fnk.noteLabel') + '</label>' +
      '<input type="text" id="fnkComment" value="' + esc(s.comment || 'fail2ban') + '">' +
      '<div class="help">' + esc(t('fnk.noteHelpPrefix')) + '</div></div>' +
      '<div class="help">' + esc(t('fnk.instantHelp1')) + esc(t('fnk.instantHelp2')) + '</div>' +
      '</div>' +

      '<div class="card">' + cardHead(t('fnk.manualTitle')) +
      '<div class="field"><label>' + t('fnk.ipLabel') + '</label>' +
      '<input type="text" id="fnkManualIps" placeholder="' + esc(t('fnk.manualIpsPlaceholder')) + '">' +
      '<div class="help">' + esc(t('fnk.loopbackNote1')) + esc(t('fnk.loopbackNote2b')) + '</div></div>' +
      // 三颗按钮在中文界面排成一行（见 .foot-3）；英文标签最长 27 字符，
      // 均分后放不下，仍按原来的两行折行。
      cardFoot(
        '<button class="btn" data-act="fnk-push-all">' + t('fnk.pushAll') + '</button>' +
        '<button class="btn" data-act="fnk-push">' + t('fnk.addToBlacklist') + '</button>' +
        '<button class="btn danger" data-act="fnk-remove">' + t('fnk.removeFromBlacklist') + '</button>',
        'foot-3') +
      '</div>';
  }

  // ---- 连接：敲门管理接口的地址、鉴权与超时 ----
  function fnkConnPanel(data, s, detected) {
    return '<div class="card">' + cardHead(t('fnk.connTitle')) +
      '<div class="field"><label>' + t('fnk.baseUrlLabel') + '</label>' +
      '<input type="text" id="fnkBaseUrl" value="' + esc(s.baseUrl || '') +
      '" placeholder="' + esc(detected.baseUrl || 'http://127.0.0.1:7998') + '">' +
      '<div class="help">' + t('fnk.baseUrlHelpText') + '</div></div>' +
      '<div class="field"><label>' + t('fnk.authLabel') + '</label><select id="fnkAuthMode">' +
      (data.authModes || []).map(function (item) {
        return option(item.value, tSrc(item.label), s.authMode);
      }).join('') + '</select><div class="help">' + t('fnk.authHelpText') + '</div></div>' +
      '<div class="field"><label>' + t('fnk.headerNameLabel') + '</label>' +
      '<input type="text" id="fnkAuthHeader" value="' + esc(s.authHeader || 'x-fn-knock-admin-auth') + '">' +
      '<div class="help">' + esc(t('fnk.headerNameHelpText')) + '</div></div>' +
      '<div class="field"><label>' + t('fnk.credentialLabel') + '</label>' +
      '<input type="text" id="fnkAuthValue" value="' + esc(s.authValue || '') +
      '" placeholder="' + esc(t('fnk.credentialPlaceholder')) + '">' +
      '<div class="help">' + esc(t('fnk.credentialHelpText')) + '</div></div>' +
      '<div class="field"><label>' + t('fnk.timeoutLabel') + '</label>' +
      '<input type="number" id="fnkTimeout" min="2" max="60" value="' + esc(s.timeout || 8) + '"></div>' +
      cardFoot('<button class="btn" data-act="fnk-test">' + t('common.testConnection') + '</button>') +
      '</div>';
  }

  // ---- 运行状态：本机探测结果 ----
  function fnkStatusPanel(data, s, detected, f2bState, pollInterval) {
    return '<div class="card">' + cardHead(t('fnk.probeTitle')) +
      '<dl class="kv">' +
      // 同样是词条自带徽章的写法：外层不再包 <span class="badge …">。
      kv(t('fnk.installState'), detected.installed
        ? t('fnk.badgeInstalled')
        : t('fnk.badgeNotDetected')) +
      kv(t('fnk.varDir'), '<span class="mono">' + esc(detected.varDir || '—') + '</span>') +
      kv(t('fnk.backend'), detected.running
        ? '<span class="badge ok">' + t('fnk.listening') + '</span> <span class="mono">127.0.0.1:' +
          esc(detected.port) + '</span>'
        : t('fnk.badgeNoResponse')) +
      kv(t('fnk.localSecret'), detected.secretFound
        ? t('fnk.badgeReadable')
        : t('fnk.badgeNotFound')) +
      kv('fail2ban', f2bState.installed
        ? (f2bState.running
          ? t('notify.badgeRunning')
          : t('notify.badgeStopped'))
        : t('dash.badgeNotInstalled')) +
      kv(t('fnk.pollIntervalRow'), esc(t('fnk.pollIntervalValue', { n: pollInterval }))) +
      '</dl>' +
      cardFoot('<button class="btn" data-act="fnk-test">' + t('common.testConnection') + '</button>') +
      '</div>';
  }

  // ---- 黑名单：敲门那边的通用黑名单分页表 ----
  function fnkListPanel() {
    var bl = state.fnkBlacklist;
    // 「刷新列表」放在标题右侧同一行：它只影响下面这张表，
    // 掉到下一行会让人以为是整页的操作。
    var html = '<div class="card">' + cardHead(t('fnk.blacklistTitle'),
      '<button class="btn sm" data-act="fnk-reload">' + t('common.refreshList') + '</button>', 'ch-inline') +
      '<div class="toolbar">' +
      '<input type="text" id="fnkSearch" class="toolbar-search" placeholder="' +
      esc(t('fnk.searchPlaceholder')) + '" value="' + esc(state.fnkOpts.search) + '">' +
      '</div>';

    if (!bl) {
      html += t('fnk.loadingInline');
    } else if (bl.error) {
      html += '<div class="empty">' + esc(bl.error) + '</div>';
    } else {
      var items = fnkBlacklistItems();
      if (!items.length) {
        html += t('fnk.blacklistEmptyInline');
      } else {
        html += '<div class="table-wrap"><table class="fixed fnk-table"><thead><tr>' +
          '<th class="c-ip">IP</th><th class="c-source">' + t('fnk.colSource') + '</th>' +
          '<th class="c-note">' + t('fnk.colNote') + '</th>' +
          '<th class="c-exp">' + t('ban.colExpires') + '</th><th class="c-acts"></th>' +
          '</tr></thead><tbody>';
        items.forEach(function (item) {
          var ip = item.ip || item.address || item.client_ip || '';
          html += '<tr>' +
            '<td class="c-ip mono">' + esc(ip) + '</td>' +
            '<td class="c-source">' + esc(item.source || '—') + '</td>' +
            '<td class="c-note">' + esc(item.comment || '—') + '</td>' +
            '<td class="c-exp">' + esc(item.expires_at || item.expiresAt || t('common.permalink')) + '</td>' +
            '<td class="c-acts"><div class="cell-actions">' +
            '<button class="btn sm danger" data-act="fnk-remove-one" data-ip="' + esc(ip) + '">' +
            t('set.remove') + '</button></div></td></tr>';
        });
        html += '</tbody></table></div>';
      }
      var payload = bl.data || {};
      var total = payload.total !== undefined ? payload.total : payload.totalCount;
      if (total !== undefined) {
        html += '<div class="help">' + esc(t('fnk.totalCount', { n: total })) + '</div>';
      }
    }
    return html + '</div>';
  }

  // ---- 联动日志：最近的同步 / 测试记录 ----
  function fnkLogPanel(log, s) {
    var html = '<div class="card">' + cardHead(t('fnk.logTitle'),
      log.length ? '<button class="btn sm" data-act="fnk-log-clear">' +
        t('notify.clearHistory') + '</button>' : '');
    if (!log.length) {
      html += '<div class="empty">' + t('fnk.logEmpty') +
        (s.enabled ? t('fnk.logEmptyOn') : t('fnk.logEmptyOff')) + '</div>';
    } else {
      html += '<div class="event-list">' +
        log.slice().reverse().map(function (entry) {
          var label = entry.action === 'unban' ? t('fnk.logUnban')
            : (entry.action === 'test' ? t('fnk.logTest') : t('fnk.logBan'));
          return '<div class="event-item ' + (entry.action === 'unban' ? 'unban' : 'ban') + '">' +
            '<span class="ev-dot"></span>' +
            '<div class="ev-body"><div class="ev-title">' + esc(label) +
            (entry.jail ? ' · ' + esc(entry.jail) : '') + ' ' +
            (entry.ok ? t('fnk.badgeSuccess') : t('fnk.badgeFailed')) +
            '</div><div class="ev-text">' +
            esc((entry.ips && entry.ips.length ? entry.ips.join(', ') : t('fnk.noIps')) +
              (entry.detail ? t('fnk.sep') + entry.detail : '')) +
            '</div></div>' +
            '<span class="ev-time">' + esc(fmtTime(entry.time)) + '</span>' +
            '</div>';
        }).join('') + '</div>';
    }
    return html + '</div>';
  }

  function draftFnknockSettings() {
    var s = fnkSettings();
    var pick = function (id, fallback) {
      var node = $(id);
      return node ? node.value.trim() : fallback;
    };
    return {
      // 开关由 onToggle 直接改内存中的 settings
      enabled: !!s.enabled,
      removeOnUnban: !!s.removeOnUnban,
      banViaFnknock: !!s.banViaFnknock,
      keepFirewall: s.keepFirewall === true,
      baseUrl: pick('#fnkBaseUrl', s.baseUrl || ''),
      authMode: pick('#fnkAuthMode', s.authMode || 'auto'),
      authHeader: pick('#fnkAuthHeader', s.authHeader || ''),
      authValue: pick('#fnkAuthValue', s.authValue || ''),
      source: pick('#fnkSource', s.source || 'manual'),
      comment: pick('#fnkComment', s.comment || 'fail2ban'),
      timeout: parseInt(pick('#fnkTimeout', s.timeout || 8), 10) || 8
    };
  }

  function saveFnknock(button) {
    busy(button, true);
    api('fnknock', { method: 'PUT', body: { settings: draftFnknockSettings() } })
      .then(function (data) {
        state.fnknock.settings = data.settings;
        state.fnknock.detected = data.detected;
        state.fnknock.banaction = data.banaction;
        var message = t('fnk.saved');
        if (data.applied && data.applied.enabled) {
          message += data.applied.keptFirewall
            ? (t('fnk.savedSwitchedPrefix') + " ") + data.applied.banaction
            : t('fnk.savedKnockOnlySuffix');
          if (data.reloaded === false) message += t('fnk.reloadFailedInline', { detail: (data.reloadError || t('common.unknown')) });
          else message += t('fnk.restartHint');
        } else if (data.applied) {
          message += t('fnk.savedRestoredSuffix');
        }
        toast(message, data.reloadError ? 'warn' : 'ok', 7000);
        return loadFnkBlacklist();
      })
      .then(function () { if (state.view === 'fnknock') renderFnknock(); })
      .catch(function (err) { toast(localizeErr(err, 'err.saveFailed', { detail: err && err.message }), 'err', 'long'); })
      .finally(function () { busy(button, false); });
  }

  function testFnknock(button) {
    busy(button, true);
    api('fnknock/test', { method: 'POST', body: { settings: draftFnknockSettings() } })
      .then(function (data) {
        toast(t('fnk.connected', { url: data.baseUrl, header: data.authHeader,
          n: (data.total || 0) }), 'ok');
        return api('fnknock').then(function (d) { state.fnknock = d; });
      })
      .then(function () { if (state.view === 'fnknock') renderFnknock(); })
      .catch(function (err) { toast(localizeErr(err, 'err.testPushFailed', { detail: err && err.message }), 'err', 'long'); })
      .finally(function () { busy(button, false); });
  }

  function fnknockSync(payload, button) {
    busy(button, true);
    api('fnknock/sync', { method: 'POST', body: payload })
      .then(function (data) {
        toast(localizeMsg(data.message, 'common.completed'), 'ok');
        return Promise.all([
          api('fnknock').then(function (d) { state.fnknock = d; }),
          loadFnkBlacklist()
        ]);
      })
      .then(function () { if (state.view === 'fnknock') renderFnknock(); })
      .catch(function (err) { toast(localizeErr(err, 'err.syncFailed', { detail: err && err.message }), 'err', 'long'); })
      .finally(function () { busy(button, false); });
  }

  function manualFnknockSync(action, button) {
    var raw = ($('#fnkManualIps') || {}).value || '';
    var ips = raw.split(/[\s,;，；]+/).filter(function (item) { return item; });
    if (!ips.length) { toast(t('fnk.needIps'), 'err'); return; }
    fnknockSync({ action: action, ips: ips }, button);
  }

  /* ------------------------------------------------- 手机端选择器 */

  // 原生 <select> 在手机上弹出的是系统自带列表：主题、行高、触控尺寸都与面板
  // 不是一套。窄屏下拦住它的默认弹层，改用底部选择条（与面板同一套令牌）。
  // 选中后仍然派发一次真正的 change 事件，页面里原有的 onChange 逻辑照旧生效 ——
  // 这样以后新增下拉时不必再写一遍手机端分支。
  var pickerCtx = null;

  function mobilePickerOn() {
    return window.innerWidth <= 720;
  }

  // 选择条标题取字段的 label：没有就退回 aria-label，都没有就不显示标题行
  function pickerLabelOf(select) {
    var field = select.closest ? select.closest(".field") : null;
    var label = field ? field.querySelector("label") : null;
    var text = label ? String(label.textContent || "").trim() : "";
    if (!text) text = String(select.getAttribute("aria-label") || "").trim();
    return text;
  }

  function closePicker() {
    var mask = $("#pickerMask");
    if (mask) mask.hidden = true;
    pickerCtx = null;
  }

  function openPicker(select) {
    var mask = $("#pickerMask");
    var list = $("#pickerList");
    var title = $("#pickerTitle");
    if (!mask || !list || !title || !select) return;
    var current = String(select.value);
    var html = "";
    for (var i = 0; i < select.options.length; i += 1) {
      var opt = select.options[i];
      var value = String(opt.value);
      html += '<button type="button" class="picker-item" data-pick="' + esc(value) + '"' +
        (opt.disabled ? " disabled" : "") + ">" +
        '<span class="lbl">' + esc(opt.textContent || value) + "</span>" +
        '<i class="dot' + (value === current ? " on" : "") + '"></i></button>';
    }
    list.innerHTML = html;
    title.textContent = pickerLabelOf(select);
    title.hidden = !title.textContent;
    pickerCtx = select;
    mask.hidden = false;
    list.scrollTop = 0;
  }

  function pickValue(value) {
    var select = pickerCtx;
    closePicker();
    if (!select) return;
    if (String(select.value) === String(value)) return;
    select.value = value;
    // 派发真正的 change：换排序字段要重置方向、切 Jail 要重拉封禁状态，
    // 全在既有的 onChange 里，这里不重复实现一遍。
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  /* ------------------------------------------------------------ 抽屉 */

  function openDrawer(title, body, foot) {
    $('#drawerTitle').textContent = title;
    $('#drawerBody').innerHTML = body;
    $('#drawerFoot').innerHTML = foot || '';
    $('#drawer').classList.add('open');
    $('#drawerMask').classList.add('open');
  }

  function closeDrawer() {
    $('#drawer').classList.remove('open');
    $('#drawerMask').classList.remove('open');
    drawerCtx.jail = null;
    drawerCtx.channelId = null;
    drawerCtx.jailLog = null;
    drawerCtx.channelSecrets = {};
    // 滑出动画（.24s）结束后清空内容。残留的隐藏表单会和页面上的输入框抢同一个 id，
    // 例如抽屉里的 #manualIp 会盖住「封禁管理」页的 #banIp，导致点封禁总提示未填 IP。
    setTimeout(function () {
      if ($('#drawer').classList.contains('open')) return;  // 期间又打开了新抽屉
      $('#drawerBody').innerHTML = '';
      $('#drawerFoot').innerHTML = '';
    }, 300);
  }

  /* --------------------------------------------------------- 交互动作 */

  function doService(action, button) {
    busy(button, true);
    api('service', { method: 'POST', body: { action: action } }).then(function (data) {
      toast(localizeMsg(data.message, 'common.completed'), 'ok');
      return refresh();
    }).catch(function (err) {
      toast(localizeErr(err, 'err.runFailed', { detail: err && err.message }), 'err');
    }).finally(function () { busy(button, false); });
  }

  // 站内确认框，返回 Promise<boolean>。
  // 不用 window.confirm：它是浏览器面板、与这套界面两套视觉，而且同步阻塞 ——
  // 升级遮罩起来以后连轮询都会一起卡住，看起来就像升级卡死。
  var confirmResolve = null;

  function closeConfirm(result) {
    var mask = $('#confirmMask');
    if (mask) mask.hidden = true;
    if (confirmResolve) {
      var fn = confirmResolve;
      confirmResolve = null;
      fn(!!result);
    }
  }

  function askConfirm(message, opts) {
    var options = opts || {};
    var mask = $('#confirmMask');
    // 没有模态（不该发生）就退化成「直接执行」，不要让一次点击静默失效
    if (!mask) return Promise.resolve(true);
    $('#confirmTitle').textContent = options.title || t('common.confirmTitle');
    // 正文可能带换行（存储清理那句话会把「保留几个」逐行列出来），
    // textContent 不会把 \n 渲染成换行，所以显式给一个能保留换行的类。
    var body = $('#confirmBody');
    body.textContent = message;
    body.classList.toggle('multiline', String(message).indexOf('\n') >= 0);
    var okBtn = $('#confirmOk');
    okBtn.textContent = options.ok || t('common.confirmOk');
    // 危险操作的主按钮用红色：和列表里的「删除」同一个视觉语义，
    // 用户不用读文案就知道这一下是破坏性的。
    okBtn.className = 'btn ' + (options.danger === false ? 'primary' : 'danger');
    $('#confirmCancel').textContent = t('common.cancel');
    mask.hidden = false;
    return new Promise(function (resolve) {
      confirmResolve = resolve;
      // 焦点给主按钮：回车即确认，与原生弹窗的习惯一致
      okBtn.focus();
    });
  }

  // 危险操作的确认统一走站内模态，返回 Promise<boolean>。
  //
  // 这里曾经用过 window.confirm：它是浏览器原生弹窗，与这套界面两套视觉 ——
  // 手机上尤其明显，弹出来是一个灰底系统对话框，按钮是系统的「取消 / 确定」，
  // 与面板里的按钮完全不是一个东西。而且它是**同步阻塞**的：弹窗期间渲染进程
  // 停住，升级遮罩里的进度轮询也跟着停，看起来像升级卡死。
  // 早期只把「一键升级」换成了站内模态，其余 13 处按「守卫写法改造成本高」留了
  // 下来，结果是同一次会话里两种弹窗交替出现。现在全部统一。
  //
  // opts.title / opts.ok 可以覆盖标题与主按钮文案（删除类用「删除」，
  // 解封类用「解封」），默认「请确认 / 确定执行」。
  function confirmDanger(message, opts) {
    var options = opts || {};
    if (state.prefs && state.prefs.confirmDanger === false) return Promise.resolve(true);
    return askConfirm(message, {
      title: options.title || t('common.confirmTitle'),
      ok: options.ok || t('common.confirmDangerOk'),
      danger: options.danger !== false
    });
  }

  function onClick(event) {
    var trigger = event.target.closest('[data-act]');
    if (!trigger) return;
    var act = trigger.dataset.act;
    var name = trigger.dataset.name;
    var ip = trigger.dataset.ip;

    if (act === 'drawer-close') { closeDrawer(); return; }

    /* --- 日志「展开/收起」------------------------------------------------- */
    /* renderLogs 的滚动补偿是按「新行从顶上顶进来」设计的：
       展开一行会让 scrollHeight 变大，那套补偿会把刚展开的行顶出可视区。
       所以这里先记住位置，用 resetScroll=true 丢掉补偿，重绘后再钉回原处。 */
    if (act === 'log-more') {
      var logKeyVal = trigger.dataset.logKey;
      if (logKeyVal) {
        var boxBefore = document.querySelector('.card.flush.log-view');
        var keepTop = boxBefore ? boxBefore.scrollTop : 0;
        expandedLogs[logKeyVal] = !expandedLogs[logKeyVal];
        renderLogs(true);
        var boxAfter = document.querySelector('.card.flush.log-view');
        if (boxAfter) boxAfter.scrollTop = keepTop;
      }
      return;
    }

    /* --- 设置页标签条 --------------------------------------------------- */

    // 标签按钮自带 data-set-tab，不走 data-act；这里兜一层是为了键盘/未来扩展
    var setTabBtn = event.target.closest('[data-set-tab]');
    if (setTabBtn) { setSettingsTab(setTabBtn.dataset.setTab); return; }

    if (act === 'copy-ip') { copyText(ip, trigger); return; }
    if (act === 'copy-path') { copyText(trigger.dataset.path, trigger); return; }

    // 行复选框的勾选由 onChange 处理（点击时 checked 已更新，这里什么也不做）
    if (act === 'select-ip') return;

    /* --- 排序控件 ------------------------------------------------------- */

    if (act === 'sort-dir') {
      var sorted = sortStateOf(trigger.dataset.scope);
      sorted.dir = sorted.dir === 'asc' ? 'desc' : 'asc';
      rerenderSort(trigger.dataset.scope);
      return;
    }

    /* --- 单 Jail 日志 --------------------------------------------------- */

    if (act === 'jail-log') { openJailLog(name); return; }
    if (act === 'jail-log-refresh') { loadJailLog(name || drawerCtx.jailLog); return; }

    /* --- 白名单 Chip ---------------------------------------------------- */

    if (act === 'ignoreip-add') { addIgnoreIpFromInput(); return; }

    if (act === 'ignoreip-remove') {
      var index = parseInt(trigger.dataset.index, 10);
      var items = ignoreIpState();
      if (!isNaN(index) && index >= 0 && index < items.length) items.splice(index, 1);
      // 删掉的正好是正在编辑的那条时，退出编辑态，否则索引会指向错位的条目
      if (state.ignoreIpEdit === index) state.ignoreIpEdit = null;
      else if (state.ignoreIpEdit !== null && state.ignoreIpEdit > index) state.ignoreIpEdit -= 1;
      renderIgnoreIpList();
      return;
    }

    if (act === 'ignoreip-edit') {
      var editIndex = parseInt(trigger.dataset.index, 10);
      state.ignoreIpEdit = isNaN(editIndex) ? null : editIndex;
      renderIgnoreIpList();
      var editInput = $('#ignoreIpEdit');
      if (editInput) { editInput.focus(); editInput.select(); }
      return;
    }

    if (act === 'ignoreip-cancel') {
      state.ignoreIpEdit = null;
      renderIgnoreIpList();
      return;
    }

    if (act === 'ignoreip-save') {
      saveIgnoreIpEdit();
      return;
    }

    if (act === 'install') {
      confirmDanger(t('dash.installConfirm'),
        { title: t('dash.installNow'), ok: t('dash.installNow') }).then(function (yes) {
        if (!yes) return;
        busy(trigger, true);
        return api('install', { method: 'POST', body: {} }).then(function (data) {
          toast(localizeMsg(data.message, 'dash.installDone'), 'ok');
          return refresh();
        }).catch(function (err) { toast(localizeErr(err, 'err.runFailed', { detail: err && err.message }), 'err', 'long'); })
          .finally(function () { busy(trigger, false); });
      });
      return;
    }

    if (act === 'svc') { doService(trigger.dataset.svc, trigger); return; }
    if (act === 'refresh') { refresh(true); return; }
    if (act === 'fnk-save') { saveFnknock(trigger); return; }
    if (act === 'fnk-test') { testFnknock(trigger); return; }
    if (act === 'fnk-reload') {
      loadFnkBlacklist().then(function () { if (state.view === 'fnknock') renderFnknock(); });
      return;
    }
    if (act === 'fnk-push-all') { fnknockSync({ action: 'push-all' }, trigger); return; }
    if (act === 'fnk-push') { manualFnknockSync('push', trigger); return; }
    if (act === 'fnk-remove') { manualFnknockSync('remove', trigger); return; }
    if (act === 'fnk-remove-one') {
      confirmDanger(t('fnk.removeConfirm', { ip: ip }),
        { title: t('common.delete'), ok: t('common.delete') })
        .then(function (yes) {
          if (!yes) return;
          fnknockSync({ action: 'remove-one', ips: [ip] }, trigger);
        });
      return;
    }
    if (act === 'fnk-log-clear') {
      api('fnknock/log/clear', { method: 'POST', body: {} })
        .then(function () { return api('fnknock'); })
        .then(function (data) {
          state.fnknock = data;
          toast(t('fnk.logCleared'), 'ok');
          if (state.view === 'fnknock') renderFnknock();
        })
        .catch(function (err) { toast(localizeErr(err, 'err.clearFailed', { detail: err && err.message }), 'err'); });
      return;
    }

    if (act === 'jail-edit') { openJailEditor(name); return; }

    if (act === 'view-bans') {
      state.bans.jail = name;
      setView('bans');
      return;
    }

    if (act === 'jail-new') { openJailCreator(); return; }

    if (act === 'jail-save') {
      var values = collectFields($('#drawerBody'));
      if (!Object.keys(values).length) { toast(t('err.noChanges'), 'warn'); return; }
      busy(trigger, true);
      api('jails/' + encodeURIComponent(name), { method: 'PUT', body: { values: values, reload: reloadFlag() } })
        .then(function (data) {
          toast(data.reloaded ? t('set.savedReloaded') : t('jail.saved'), data.reloadError ? 'warn' : 'ok');
          if (data.reloadError) toast(t('err.reloadFailedPrefix') + data.reloadError, 'err');
          closeDrawer();
          return refresh();
        }).catch(function (err) { toast(localizeErr(err, 'err.saveFailed', { detail: err && err.message }), 'err'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'jail-create') {
      var newName = ($('#newJailName') || {}).value || '';
      newName = newName.trim();
      if (!newName) { toast(t('err.fillJailName'), 'warn'); return; }
      var newValues = collectFields($('#drawerBody'));
      newValues.enabled = newValues.enabled || 'true';
      busy(trigger, true);
      api('jails', { method: 'POST', body: { name: newName, values: newValues, reload: reloadFlag() } })
        .then(function () {
          toast((t('jail.createdPrefix') + " ") + newName, 'ok');
          closeDrawer();
          return refresh();
        }).catch(function (err) { toast(localizeErr(err, 'err.createFailed', { detail: err && err.message }), 'err'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'jail-reset') {
      confirmDanger(t('jail.unmanageConfirm'),
        { title: t('jail.unmanage'), ok: t('jail.unmanage') }).then(function (yes) {
        if (!yes) return;
        busy(trigger, true);
        return api('jails/' + encodeURIComponent(name), { method: 'DELETE', body: { reload: reloadFlag() } })
          .then(function () { toast(t('jail.unmanaged'), 'ok'); closeDrawer(); return refresh(); })
          .catch(function (err) { toast(localizeErr(err, 'err.saveFailed', { detail: err && err.message }), 'err'); })
          .finally(function () { busy(trigger, false); });
      });
      return;
    }

    if (act === 'jail-start' || act === 'jail-stop') {
      busy(trigger, true);
      api('jails/' + encodeURIComponent(name) + '/actions', {
        method: 'POST',
        body: { action: act === 'jail-start' ? 'start' : 'stop' }
      }).then(function (data) {
        toast(localizeMsg(data.message, 'common.done'), 'ok');
        return refresh();
      }).catch(function (err) { toast(localizeErr(err, 'err.runFailed', { detail: err && err.message }), 'err'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'ban') {
      // 「配置 Jail」抽屉与「封禁管理」页各有一个手动封禁输入框，按按钮所在位置取，
      // 不能用 #manualIp || #banIp 这种顺序盲取 —— 抽屉关闭后它的 DOM 仍会短暂存在
      var input = trigger.closest('#drawerBody') ? $('#manualIp') : $('#banIp');
      var value = input ? input.value.trim() : '';
      if (!value) { toast(t('err.fillIp'), 'warn'); return; }
      busy(trigger, true);
      api('jails/' + encodeURIComponent(name) + '/actions', { method: 'POST', body: { action: 'ban', ip: value } })
        .then(function (data) { toast(localizeMsg(data.message, 'ban.banned'), 'ok'); if (input) input.value = ''; return refresh(); })
        .catch(function (err) { toast(localizeErr(err, 'err.banFailed', { detail: err && err.message }), 'err'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'unban') {
      busy(trigger, true);
      api('jails/' + encodeURIComponent(name) + '/actions', { method: 'POST', body: { action: 'unban', ip: ip } })
        .then(function (data) { toast(localizeMsg(data.message, 'ban.unbanned'), 'ok'); return refresh(); })
        .catch(function (err) { toast(localizeErr(err, 'err.unbanFailed', { detail: err && err.message }), 'err'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'unban-all') {
      confirmDanger(t('ban.confirmUnbanJail'),
        { title: t('ban.unbanAll'), ok: t('ban.unbanAll') }).then(function (yes) {
        if (!yes) return;
        busy(trigger, true);
        return api('jails/' + encodeURIComponent(name) + '/actions', { method: 'POST', body: { action: 'unban-all' } })
          .then(function (data) { toast(localizeMsg(data.message, 'ban.unbanAllDone'), 'ok'); return refresh(); })
          .catch(function (err) { toast(localizeErr(err, 'err.unbanFailed', { detail: err && err.message }), 'err'); })
          .finally(function () { busy(trigger, false); });
      });
      return;
    }

    // 汇总视图：一个 IP 可能同时落在多个 Jail 里，逐个解封
    if (act === 'unban-multi') {
      var unbanJails = String(trigger.dataset.jails || '').split(',').filter(function (item) { return item; });
      if (!unbanJails.length) { toast(t('err.orphanRecord'), 'err'); return; }
      confirmDanger(t('ban.confirmUnbanFrom', { jails: unbanJails.join(t('common.dunhao')), ip: ip }),
        { title: t('common.unban'), ok: t('common.unban') }).then(function (yes) {
          if (!yes) return;
          busy(trigger, true);
          return Promise.all(unbanJails.map(function (jail) {
            return api('jails/' + encodeURIComponent(jail) + '/actions',
              { method: 'POST', body: { action: 'unban', ip: ip } });
          })).then(function () {
            toast((t('ban.unbanned') + " ") + ip, 'ok');
            return refresh();
          }).catch(function (err) { toast(localizeErr(err, 'err.unbanFailed', { detail: err && err.message }), 'err'); })
            .finally(function () { busy(trigger, false); });
        });
      return;
    }

    // 汇总视图：勾选多个 IP 后一次性解封（逐条调 unban-multi 的后端动作，最后汇总结果）
    if (act === 'unban-selected') {
      var picks = selectedIps();
      if (!picks.length) { toast(t('ban.pickFirst'), 'warn'); return; }
      var plan = {};
      var entries = (state.bans.all && state.bans.all.entries) || [];
      entries.forEach(function (item) {
        if (!state.bans.selected[item.ip]) return;
        plan[item.ip] = (item.jails || []).filter(function (j) { return j; });
      });
      if (!picks.length) { toast(t('err.selectionGone'), 'warn'); return; }
      confirmDanger(t('ban.confirmUnbanSelected', { n: picks.length }),
        { title: t('ban.unbanSelected'), ok: t('ban.unbanSelected') }).then(function (yes) {
        if (!yes) return;
        busy(trigger, true);
        var done = 0;
        var failed = [];
        var queue = Promise.resolve();
        picks.forEach(function (targetIp) {
          var jails = plan[targetIp] || [];
          queue = queue.then(function () {
            if (!jails.length) { failed.push(targetIp + t('err.orphanJail')); return null; }
            return Promise.all(jails.map(function (jail) {
              return api('jails/' + encodeURIComponent(jail) + '/actions',
                { method: 'POST', body: { action: 'unban', ip: targetIp } });
            })).then(function () { done++; })
              .catch(function (err) { failed.push(targetIp + t('common.colon') + localizeErr(err, 'err.unbanFailed', { detail: err && err.message })); });
          });
        });
        return queue.then(function () {
          if (failed.length) {
            toast(t('ban.unbannedPartial', { done: done, failed: failed.length }) +
              failed.slice(0, 3).join(t('common.semi')) + (failed.length > 3 ? ' …' : ''), 'warn', 'long');
          } else {
            toast(t('ban.unbannedCount', { n: done }), 'ok');
          }
          state.bans.selected = {};
          return refresh();
        }).finally(function () { busy(trigger, false); });
      });
      return;
    }

    if (act === 'clear-selected') {
      state.bans.selected = {};
      renderBans();
      return;
    }

    if (act === 'select-all') {
      var visible = filteredBanRecords();
      var selectAll = !!trigger.checked;
      visible.forEach(function (item) {
        if (selectAll) state.bans.selected[item.ip] = true;
        else delete state.bans.selected[item.ip];
      });
      // 全选只影响当前筛选出来的行，其余已勾选的保持不动
      renderBans();
      return;
    }

    // 汇总视图：一次清空所有运行中 Jail 的封禁列表
    if (act === 'unban-all-jails') {
      var allJails = (state.jails || []).filter(function (j) { return j.active; })
        .map(function (j) { return j.name; });
      if (!allJails.length) { toast(t('err.noJailRunning'), 'err'); return; }
      confirmDanger(t('ban.confirmUnbanAllJails', { n: allJails.length }),
        { title: t('ban.unbanAll'), ok: t('ban.unbanAll') }).then(function (yes) {
        if (!yes) return;
        busy(trigger, true);
        return Promise.all(allJails.map(function (jail) {
          return api('jails/' + encodeURIComponent(jail) + '/actions',
            { method: 'POST', body: { action: 'unban-all' } });
        })).then(function () {
          toast(t('ban.unbannedAllJails', { n: allJails.length }), 'ok');
          return refresh();
        }).catch(function (err) { toast(localizeErr(err, 'err.unbanFailed', { detail: err && err.message }), 'err'); })
          .finally(function () { busy(trigger, false); });
      });
      return;
    }

    if (act === 'notif-save') {
      saveNotifications(notifSettingsFromForm(), trigger, t('notify.saved'));
      return;
    }

    /* --- 通知事件开关 --------------------------------------------------- */

    /* --- 投递记录 ------------------------------------------------------- */

    if (act === 'deliv-filter') {
      var nextStatus = trigger.dataset.status || 'all';
      if (state.deliv.status === nextStatus) return;
      state.deliv.status = nextStatus;
      // 筛选与「已读快照」无关：换筛选要重新取一份，不能让旧结果继续顶着；
      // 列表内容整批换掉，滚动位置也回到顶端
      state.deliv.data = null;
      state.deliv.resetScroll = true;
      loadDeliveries().then(function () { if (inSettingsTab('notify')) renderSettings(); });
      return;
    }

    if (act === 'deliv-refresh') {
      busy(trigger, true);
      loadDeliveries().then(function () {
        if (inSettingsTab('notify')) renderSettings();
      }).finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'deliv-clear') {
      askConfirm(t('notify.delivClearConfirm'), {
        title: t('notify.delivClear'),
        ok: t('notify.delivClear')
      }).then(function (yes) {
        if (!yes) return;
        busy(trigger, true);
        return api('notifications/deliveries/clear', { method: 'POST', body: {} })
          .then(function () {
            toast(t('notify.delivCleared'), 'ok');
            state.deliv.data = null;
            return loadDeliveries();
          })
          .then(function () { if (inSettingsTab('notify')) renderSettings(); })
          .catch(function (err) { toast(localizeErr(err, 'err.clearFailed', { detail: err && err.message }), 'err'); })
          .finally(function () { busy(trigger, false); });
      });
      return;
    }

    /* --- 存储 ----------------------------------------------------------- */

    if (act === 'storage-clean') {
      cleanStorage(trigger.dataset.target || 'logs', trigger);
      return;
    }

    /* --- 更新 ----------------------------------------------------------- */

    if (act === 'update-check') { checkUpdate(true, trigger); return; }
    if (act === 'update-install') { startUpgrade(trigger); return; }

    /* 更新代理：保存时后端会收敛地址（补 http://、丢掉不支持的协议），
       所以保存后用返回的 prefs 重绘，让输入框显示真正生效的值。 */
    if (act === 'update-proxy-save') { saveUpdateProxy(false); return; }
    if (act === 'update-token-save') { saveUpdateToken(false); return; }
    if (act === 'update-token-clear') { saveUpdateToken(true); return; }
    if (act === 'update-proxy-clear') { saveUpdateProxy(true); return; }

    if (act === 'channel-new') { openChannelEditor(null); return; }

    if (act === 'channel-edit') {
      var editId = trigger.dataset.id;
      var found = (state.notifications.settings.channels || []).filter(function (item) {
        return item.id === editId;
      })[0];
      if (!found) { toast(t('err.channelNotFound'), 'err'); return; }
      openChannelEditor(found);
      return;
    }

    if (act === 'channel-delete' || act === 'channel-remove') {
      var removeId = act === 'channel-remove' ? drawerCtx.channelId : trigger.dataset.id;
      if (!removeId) { closeDrawer(); return; }
      confirmDanger(t('notify.deleteConfirm'),
        { title: t('common.delete'), ok: t('common.delete') }).then(function (yes) {
        if (!yes) return;
        var afterDelete = notifSettingsFromForm();
        afterDelete.channels = afterDelete.channels.filter(function (item) {
          return item.id !== removeId;
        });
        saveNotifications(afterDelete, trigger, t('notify.channelDeleted')).then(closeDrawer);
      });
      return;
    }

    if (act === 'channel-save') {
      var draft = draftChannel();
      var invalid = validateChannel(draft);
      if (invalid) { toast(invalid, 'warn'); return; }
      var collection = notifSettingsFromForm();
      var replaced = false;
      collection.channels = collection.channels.map(function (item) {
        if (draft.id && item.id === draft.id) { replaced = true; return draft; }
        return item;
      });
      if (!replaced) collection.channels.push(draft);
      saveNotifications(collection, trigger, t('notify.channelSaved')).then(closeDrawer);
      return;
    }

    if (act === 'channel-test' || act === 'channel-test-draft') {
      var isDraft = act === 'channel-test-draft';
      var payload = isDraft
        ? { channel: draftChannel() }
        : { channelId: trigger.dataset.id };
      if (payload.channel) {
        var problem = validateChannel(payload.channel);
        if (problem) { toast(problem, 'warn'); return; }
      }
      var testId = isDraft ? '' : (trigger.dataset.id || '');
      // 发送期间按钮显示「发送中…」：一次失败的测试要等上游超时（最长 10 秒），
      // 期间按钮没有任何变化的话，用户会以为点了没反应、连着点好几次。
      state.notifications.testing = testId;
      if (!isDraft && inSettingsTab('notify')) renderSettings();
      busy(trigger, true);
      api('notifications/test', { method: 'POST', body: payload })
        .then(function (data) {
          var name = t('common.success');
          (state.notifications.settings.channels || []).forEach(function (item) {
            if (item.id === testId) name = item.name || item.type || name;
          });
          toast(t('notify.testOk', { name: name }), 'ok');
        })
        .catch(function (err) { toast(localizeErr(err, 'err.testPushFailed', { detail: err && err.message }), 'err', 'long'); })
        .finally(function () {
          state.notifications.testing = '';
          busy(trigger, false);
          // 测试一定会写一条投递记录，但列表是上一次进页面时的快照 ——
          // 不重新取一遍，用户点完测试看到的还是「还没有投递记录」。
          refreshDeliveries();
        });
      return;
    }

    if (act === 'filter-edit') { openFilter(name); return; }

    // 过滤器列表：切换「已启用 / 未启用 / 全部」分类
    if (act === 'filter-status') {
      var nextStatus = trigger.dataset.status;
      if (!nextStatus || state.filterOpts.status === nextStatus) return;
      state.filterOpts.status = nextStatus;
      renderFilters();
      return;
    }

    if (act === 'filter-new') { openFilterCreateDrawer(''); return; }
    if (act === 'filter-template') { openFilterCreateDrawer(null); return; }

    if (act === 'filter-create') {
      var ftName = ($('#ftName') || {}).value.trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(ftName)) {
        toast(t('err.filterNameChars'), 'err');
        return;
      }
      var ftFailregex = splitLines(($('#ftFailregex') || {}).value);
      if (!ftFailregex.length) { toast(t('err.needFailregex'), 'err'); return; }
      busy(trigger, true);
      api('filters/' + encodeURIComponent(ftName), {
        method: 'PUT',
        body: {
          failregex: ftFailregex,
          ignoreregex: splitLines(($('#ftIgnoreregex') || {}).value),
          reload: reloadFlag()
        }
      }).then(function (data) {
        toast(data.reloaded ? t('filter.createdReloaded', { name: ftName }) : t('filter.created', { name: ftName }),
          data.reloadError ? 'warn' : 'ok');
        if (data.reloadError) toast(t('err.reloadFailedPrefix') + data.reloadError, 'err');
        closeDrawer();
        return refresh().then(function () { openFilter(ftName); });
      }).catch(function (err) { toast(localizeErr(err, 'err.createFailed', { detail: err && err.message }), 'err', 'long'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'filter-save') {
      busy(trigger, true);
      api('filters/' + encodeURIComponent(name), {
        method: 'PUT',
        body: {
          failregex: splitLines($('#filterFailregex').value),
          ignoreregex: splitLines($('#filterIgnoreregex').value),
          reload: reloadFlag()
        }
      }).then(function (data) {
        toast(data.reloaded ? t('filter.savedReloaded') : t('filter.saved'), data.reloadError ? 'warn' : 'ok');
        if (data.reloadError) toast(t('err.reloadFailedPrefix') + data.reloadError, 'err');
        return openFilter(name);
      }).catch(function (err) { toast(localizeErr(err, 'err.saveFailed', { detail: err && err.message }), 'err'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'filter-delete') {
      confirmDanger(t('filter.deleteConfirmInline', { name: name }),
        { title: t('common.delete'), ok: t('common.delete') })
        .then(function (yes) {
          if (!yes) return;
          busy(trigger, true);
          return api('filters/' + encodeURIComponent(name), { method: 'DELETE', body: { reload: reloadFlag() } })
            .then(function () { toast(t('filter.deleted'), 'ok'); return openFilter(name); })
            .catch(function (err) { toast(localizeErr(err, 'err.deleteFailed', { detail: err && err.message }), 'err'); })
            .finally(function () { busy(trigger, false); });
        });
      return;
    }

    if (act === 'settings-save') {
      var settingsValues = collectFields($('#settingsForm'));
      // ignoreip 是自定义控件，不进 data-field；在这里拼回空格分隔字符串，值没变就不提交
      if (state.settings) {
        var original = String((state.settings.values && state.settings.values.ignoreip) || '')
          .split(/\s+/).filter(function (item) { return item; }).join(' ');
        var draft = ignoreIpState().join(' ');
        if (draft !== original) settingsValues.ignoreip = draft;
      }
      if (!Object.keys(settingsValues).length) { toast(t('err.noChanges'), 'warn'); return; }
      busy(trigger, true);
      api('settings', { method: 'PUT', body: { values: settingsValues, reload: reloadFlag() } })
        .then(function (data) {
          toast(data.reloaded ? t('set.savedReloaded') : t('jail.saved'), data.reloadError ? 'warn' : 'ok');
          if (data.reloadError) toast(t('err.reloadFailedPrefix') + data.reloadError, 'err');
          return refresh();
        }).catch(function (err) { toast(localizeErr(err, 'err.saveFailed', { detail: err && err.message }), 'err'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'backup-save') {
      busy(trigger, true);
      api('backup', { method: 'PUT', body: { settings: backupSettingsFromForm() } })
        .then(function (data) {
          state.backup.settings = data.settings;
          state.backup.directory = data.directory;
          state.backup.backups = data.backups;
          toast(t('set.backupSaved'), 'ok');
          return refresh();
        })
        .catch(function (err) { toast(localizeErr(err, 'err.saveFailed', { detail: err && err.message }), 'err'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'backup-run') {
      busy(trigger, true);
      api('backup/run', { method: 'POST', body: {} })
        .then(function (data) {
          toast(t('set.backupCreatedPrefix') + data.name, 'ok');
          return refresh();
        })
        .catch(function (err) { toast(localizeErr(err, 'err.runFailed', { detail: err && err.message }), 'err', 'long'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    // 「导出配置」：先生成一份归档，再直接把这一份下载下来。
    // 生成与下载分成两步是后端契约决定的（/api/backup/run 只写盘、不回字节），
    // 前端把两步串起来，用户看到的是一次「导出」。
    if (act === 'backup-export') {
      busy(trigger, true);
      api('backup/run', { method: 'POST', body: {} })
        .then(function (data) {
          var name = data && data.name;
          if (!name) throw new Error(t('common.unknownError'));
          var link = document.createElement('a');
          link.href = 'api/backup/download?name=' + encodeURIComponent(name);
          link.download = name;
          document.body.appendChild(link);
          link.click();
          link.remove();
          toast(t('set.backupCreatedPrefix') + name, 'ok');
          return refresh();
        })
        .catch(function (err) { toast(localizeErr(err, 'err.exportFailed', { detail: err && err.message }), 'err', 'long'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'backup-delete') {
      confirmDanger(t('set.backupDeleteConfirmInline', { name: name }),
        { title: t('common.delete'), ok: t('common.delete') })
        .then(function (yes) {
          if (!yes) return;
          return api('backup/delete', { method: 'POST', body: { name: name } })
            .then(function () { toast(t('set.backupDeleted'), 'ok'); return refresh(); })
            .catch(function (err) { toast(localizeErr(err, 'err.deleteFailed', { detail: err && err.message }), 'err'); });
        });
      return;
    }

    // 恢复是覆盖性操作：先确认，成功后无论 reload 成没成功都要把整页数据重拉，
    // 因为 jail 配置可能已经整片换掉了。reload 失败单独提示，不当作恢复失败。
    if (act === 'backup-restore') {
      confirmDanger(t('set.backupRestoreConfirm', { name: backupLabel(name) }),
        { title: t('set.backupRestore'), ok: t('set.backupRestore') }).then(function (yes) {
        if (!yes) return;
        busy(trigger, true);
        return api('backup/restore', { method: 'POST', body: { name: name } })
          .then(function (data) {
            toast(t('set.backupRestoreDone'), 'ok');
            if (data && data.reload && data.reload.ok === false) {
              toast(t('set.backupRestoreReloadFailed') + (data.reload.error || ''), 'warn', 'long');
            }
            // 配置换了，缓存里那些按旧配置渲染的数据全部作废
            state.settings = null;
            state.ignoreIpDraft = null;
            state.jails = [];
            state.filters = [];
            state.overview = null;
            return refresh();
          })
          .catch(function (err) { toast(localizeErr(err, 'err.restoreFailed', { detail: err && err.message }), 'err', 'long'); })
          .finally(function () { busy(trigger, false); });
      });
      return;
    }

    if (act === 'prefs-save') {
      // 面板行为 / 外观两个分区都可能触发保存：缺哪个控件就沿用当前值，
      // 不能因为「这一屏没有那个输入框」把别的偏好重置掉。
      var cur = prefsOf();
      var prefs = {
        theme: $('#prefTheme') ? $('#prefTheme').value : (cur.theme || 'auto'),
        lang: $('#prefLang') ? $('#prefLang').value : (cur.lang || ''),
        sidebar: $('#prefSidebar') ? $('#prefSidebar').value : (cur.sidebar || 'auto'),
        density: $('#prefDensity') ? $('#prefDensity').value : (cur.density || 'comfortable'),
        logLines: $('#prefLogLines')
          ? (parseInt($('#prefLogLines').value, 10) || 400) : (cur.logLines || 400),
        autoReload: state.prefs.autoReload !== false,
        confirmDanger: state.prefs.confirmDanger !== false
      };
      busy(trigger, true);
      api('prefs', { method: 'PUT', body: { prefs: prefs } }).then(function (data) {
        state.prefs = data.prefs;
        state.logOpts.lines = data.prefs.logLines;
        applyTheme(data.prefs.theme);
        applyDensity(data.prefs.density);
        applySidebarPref(data.prefs.sidebar);
        applyLangPref(data.prefs.lang);
        toast(t('set.prefsSaved'), 'ok');
        render();
      }).catch(function (err) { toast(localizeErr(err, 'err.saveFailed', { detail: err && err.message }), 'err'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'storage-refresh') {
      busy(trigger, true);
      api('storage').then(function (d) {
        state.storage = d;
        renderSettings();
      }).catch(function (err) { toast(localizeErr(err, 'err.loadFailed', { detail: err && err.message }), 'err'); })
        .finally(function () { busy(trigger, false); });
      return;
    }

    if (act === 'log-level') {
      // 纯前端筛选：日志已经全部拉下来了，切级别不再发请求
      state.logOpts.level = trigger.dataset.level || 'all';
      renderLogs(true);
      return;
    }

    if (act === 'logs-refresh') { refresh(); return; }

    if (act === 'logs-export') {
      var lines = (state.logs && state.logs.lines) || [];
      if (!lines.length) { toast(t('err.nothingToExport'), 'warn'); return; }
      var blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = url;
      link.download = 'fail2ban-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '') + '.log';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      return;
    }
  }

  function splitLines(text) {
    return String(text || '').split('\n').map(function (line) { return line.trim(); })
      .filter(function (line) { return line.length > 0; });
  }

  function reloadFlag() {
    return !(state.prefs && state.prefs.autoReload === false);
  }

  function openJailCreator() {
    var fields = (state.meta.jailFields || []).map(function (f) {
      var copy = Object.assign({}, f);
      if (f.key === 'enabled') {
        return '<div class="field"><label>' + esc(tSrc(f.label)) + '</label>' +
          '<div class="switch">' + switchToggle('data-toggle', 'enabled', true, tSrc(f.label)) +
          ("<span class=\"hint\" data-bool-label=\"enabled\">" + t('common.enabled') + "</span>") +
          '<input type="hidden" data-field="enabled" data-orig="false" value="true"></div></div>';
      }
      return fieldHtml(copy, {}, {}, {}, {});
    }).join('');

    var body = ("<div class=\"field\"><label>Jail " + t('jail.colName') + "</label>") +
      ("<input type=\"text\" id=\"newJailName\" placeholder=\"" + t('jail.namePlaceholder') + "\"></div>") +
      ("<div class=\"section-title\">" + t('jail.paramsTitle') + "</div>") + fields +
      ("<div class=\"help\">" + t('jail.createHint') + "</div>");

    var foot = '<div class="spacer"></div>' +
      ("<button class=\"btn\" data-act=\"drawer-close\">" + t('common.cancel') + "</button>") +
      ("<button class=\"btn primary\" data-act=\"jail-create\">" + t('common.create') + "</button>");

    openDrawer(t('jail.newTitle'), body, foot);
  }

  function onToggle(event) {
    var boolTrack = event.target.closest('[data-toggle]');
    if (boolTrack) {
      var key = boolTrack.dataset.toggle;
      var input = $('#drawerBody [data-field="' + key + '"]') ||
        $('#settingsForm [data-field="' + key + '"]');
      var next = input && isOn(input.value) ? 'false' : 'true';
      if (input) input.value = next;
      setSwitch(boolTrack, next === 'true');
      var label = document.querySelector('[data-bool-label="' + key + '"]');
      if (label) label.textContent = next === 'true' ? t('common.enabled') : t('common.close');
      return;
    }

    var notifTrack = event.target.closest('[data-toggle-notif]');
    if (notifTrack && state.notifications) {
      var path = notifTrack.dataset.toggleNotif.split('.');
      var target = state.notifications.settings;
      for (var i = 0; i < path.length - 1; i++) target = target[path[i]];
      var leaf = path[path.length - 1];
      if (notifTrack.dataset.toggleNotif === 'browserNotify') {
        if (target[leaf]) {
          target[leaf] = false;
          setSwitch(notifTrack, false);
          return;
        }
        ensureNotificationPermission(function (granted) {
          if (!granted) return;
          target[leaf] = true;
          setSwitch(notifTrack, true);
          toast(t('jail.toggleOnHint'), 'warn');
        });
        return;
      }
      target[leaf] = !target[leaf];
      setSwitch(notifTrack, target[leaf]);
      return;
    }

    var backupTrack = event.target.closest('[data-toggle-backup]');
    if (backupTrack && state.backup) {
      var backupKey = backupTrack.dataset.toggleBackup;
      state.backup.settings[backupKey] = !state.backup.settings[backupKey];
      setSwitch(backupTrack, state.backup.settings[backupKey]);
      return;
    }

    var fnkTrack = event.target.closest('[data-toggle-fnk]');
    if (fnkTrack && state.fnknock) {
      var fnkKey = fnkTrack.dataset.toggleFnk;
      state.fnknock.settings[fnkKey] = !state.fnknock.settings[fnkKey];
      setSwitch(fnkTrack, !!state.fnknock.settings[fnkKey]);
      if (fnkKey === 'banViaFnknock') {
        // 这一块里「保留系统防火墙」子项与「只走敲门」的提示都跟着它变，
        // 直接重绘这块最省事，也避免两种状态各写一套显隐逻辑
        renderFnknock();
      }
      return;
    }

    var prefTrack = event.target.closest('[data-toggle-pref]');
    if (prefTrack) {
      var prefKey = prefTrack.dataset.togglePref;
      state.prefs[prefKey] = !(state.prefs[prefKey] !== false);
      setSwitch(prefTrack, state.prefs[prefKey]);
      return;
    }

    // 日志页的「自动刷新」是一个普通复选框，直接读它的勾选状态
    if (event.target && event.target.id === 'logAuto') {
      state.logOpts.auto = !!event.target.checked;
      if (!state.logOpts.auto) stopLogTimer();
      else loadLogs().then(function () { if (state.view === 'logs') renderLogs(); })
        .catch(function () { stopLogTimer(); });
      return;
    }

    var clearBtn = event.target.closest('[data-clear]');
    if (clearBtn) {
      var clearKey = clearBtn.dataset.clear;
      var clearInput = $('#drawerBody [data-field="' + clearKey + '"]') ||
        $('#settingsForm [data-field="' + clearKey + '"]');
      if (clearInput) clearInput.value = '';
      var clearLabel = document.querySelector('[data-bool-label="' + clearKey + '"]');
      if (clearLabel) clearLabel.textContent = t('jail.clearOverride');
      toast(t('jail.clearOverrideToast'), 'warn');
    }
  }

  function onChange(event) {
    // 排序字段下拉：换字段时重置方向（文本升序、计数降序）
    if (event.target.dataset && event.target.dataset.sortkey) {
      var sScope = event.target.dataset.sortkey;
      var sState = sortStateOf(sScope);
      sState.key = event.target.value;
      sState.dir = defaultSortDir(sScope, sState.key);
      rerenderSort(sScope);
      return;
    }

    // 行复选框 / 全选：勾选态变化要重绘，好让「解封选中」按钮与行高亮跟着更新
    var check = event.target.closest('[data-act="select-ip"]');
    if (check) {
      if (check.checked) state.bans.selected[check.dataset.ip] = true;
      else delete state.bans.selected[check.dataset.ip];
      renderBans();
      return;
    }

    if (event.target.id === 'ftTemplate') {
      applyFilterTemplate(event.target.value);
      return;
    }
    if (event.target.id === 'jailScope') {
      state.jailOpts.scope = event.target.value;
      renderJails();
      return;
    }
    if (event.target.id === 'banJail') {
      state.bans.jail = event.target.value;
      state.bans.status = null;
      renderBans();
      loadBanStatus(state.bans.jail).then(function () {
        if (state.view === 'bans') renderBans();
      }).catch(function (err) { toast(localizeErr(err, 'err.exportFailed', { detail: err && err.message }), 'err'); });
      return;
    }
    if (event.target.id === 'logLines') {
      state.logOpts.lines = parseInt(event.target.value, 10) || 400;
      refresh();
      return;
    }
    if (event.target.id === 'prefTheme') {
      applyTheme(event.target.value);
      return;
    }
    if (event.target.id === 'chType') {
      var hint = $('#chHint');
      if (hint) hint.textContent = channelTypeHint(channelTypeMeta(event.target.value));
      // 切换类型时保留同名字段的值，其余字段按新类型重建
      renderChannelFields(event.target.value, draftChannel());
    }
  }

  var searchTimer = null;

  function onInput(event) {
    if (event.target.id === 'jailSearch') {
      clearTimeout(searchTimer);
      var value = event.target.value;
      searchTimer = setTimeout(function () {
        state.jailOpts.search = value;
        var focus = document.activeElement;
        renderJails();
        var box = $('#jailSearch');
        if (box && focus && focus.id === 'jailSearch') { box.focus(); }
      }, 260);
      return;
    }
    if (event.target.id === 'banSearch') {
      // 300ms 防抖：整表重绘，太快会打断连续输入
      clearTimeout(searchTimer);
      var banNeedle = event.target.value;
      searchTimer = setTimeout(function () {
        state.bans.search = banNeedle;
        if (state.view !== 'bans') return;
        renderBans();
        var box = $('#banSearch');
        if (box) {
          box.focus();
          if (box.setSelectionRange) box.setSelectionRange(box.value.length, box.value.length);
        }
      }, 300);
      return;
    }
    if (event.target.id === 'fnkSearch') {
      clearTimeout(searchTimer);
      var fnkNeedle = event.target.value;
      searchTimer = setTimeout(function () {
        state.fnkOpts.search = fnkNeedle;
        state.fnkOpts.page = 1;
        loadFnkBlacklist().then(function () {
          if (state.view !== 'fnknock') return;
          renderFnknock();
          var box = $('#fnkSearch');
          if (box) {
            box.focus();
            box.setSelectionRange(box.value.length, box.value.length);
          }
        });
      }, 320);
      return;
    }
    if (event.target.id === 'filterSearch') {
      state.filterOpts.search = event.target.value.trim().toLowerCase();
      applyFilterSearch();
      return;
    }
    if (event.target.id === 'logKeyword') {
      clearTimeout(searchTimer);
      var text = event.target.value;
      searchTimer = setTimeout(function () {
        state.logOpts.keyword = text;
        loadLogs().then(function () {
          if (state.view !== 'logs') return;
          renderLogs(true);
          // 整页重绘会让输入框失焦，光标也回到开头 —— 重新聚焦并摆到末尾
          var box = $('#logKeyword');
          if (box) {
            box.focus();
            if (box.setSelectionRange) box.setSelectionRange(box.value.length, box.value.length);
          }
        });
      }, 320);
    }
  }

  // 当前页的搜索框（没有搜索框的页面返回 null，此时 / 不做任何事）
  function currentSearchInput() {
    switch (state.view) {
      case 'jails': return $('#jailSearch');
      case 'bans': return $('#banSearch');
      case 'filters': return $('#filterSearch');
      case 'logs': return $('#logKeyword');
      case 'fnknock': return $('#fnkSearch');
      default: return null;
    }
  }

  function onKeydown(event) {
    if (event.key === 'Enter') {
      if (event.target.id === 'logKeyword') {
        event.preventDefault();
        state.logOpts.keyword = event.target.value;
        refresh();
        return;
      }
      // 白名单输入框里回车 = 点「添加」
      if (event.target.id === 'ignoreIpInput') {
        event.preventDefault();
        addIgnoreIpFromInput();
        return;
      }
      // 行内编辑框：回车保存，与常见的表格内编辑一致
      if (event.target.id === 'ignoreIpEdit') {
        event.preventDefault();
        saveIgnoreIpEdit();
        return;
      }
    }
    if (event.key === 'Escape' && event.target.id === 'ignoreIpEdit') {
      event.preventDefault();
      state.ignoreIpEdit = null;
      renderIgnoreIpList();
    }
  }

  /* ------------------------------------------------------------ 启动 */

  function bind() {
    $('#tabs').addEventListener('click', function (event) {
      var btn = event.target.closest('button[data-view]');
      if (btn) setView(btn.dataset.view);
    });

    $('#view').addEventListener('click', onClick);
    $('#drawerFoot').addEventListener('click', onClick);
    $('#drawerBody').addEventListener('click', onClick);
    $('#view').addEventListener('change', onChange);
    $('#view').addEventListener('input', onInput);
    $('#view').addEventListener('keydown', onKeydown);
    $('#drawerBody').addEventListener('click', onToggle);
    $('#view').addEventListener('click', onToggle);
    $('#drawerBody').addEventListener('change', onChange);

    $('#drawerMask').addEventListener('click', closeDrawer);
    $('#drawerClose').addEventListener('click', closeDrawer);

    // 手机端选择条：点「取消」或遮罩关闭，点某一项即选中。
    // 用 mousedown 而不是 click 拦截 select 的默认弹层：click 时系统弹层
    // 可能已经开始展开，拦不住。
    var pickerMask = $('#pickerMask');
    if (pickerMask) {
      pickerMask.addEventListener('click', function (event) {
        if (event.target.closest('#pickerCancel') || event.target === pickerMask) {
          event.preventDefault();
          closePicker();
          return;
        }
        var item = event.target.closest('[data-pick]');
        if (item && !item.disabled) {
          event.preventDefault();
          pickValue(item.dataset.pick);
        }
      });
    }
    document.addEventListener('mousedown', function (event) {
      if (!mobilePickerOn()) return;
      var select = event.target.closest ? event.target.closest('select') : null;
      if (!select || select.disabled) return;
      // 只拦「单选、选项已就绪」的普通下拉；多选与非 select 一律放行
      if (select.multiple) return;
      event.preventDefault();
      openPicker(select);
    }, true);
    document.addEventListener('touchstart', function (event) {
      if (!mobilePickerOn()) return;
      var select = event.target.closest ? event.target.closest('select') : null;
      if (!select || select.disabled || select.multiple) return;
      event.preventDefault();
      openPicker(select);
    }, { capture: true, passive: false });

    $('#menuToggle').addEventListener('click', openSidebar);
    $('#scrim').addEventListener('click', closeSidebar);
    $('#btnCollapse').addEventListener('click', toggleCollapsed);

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        // 按层级从最上面关：确认框在最上层，它开着时 Esc 只关它，
        // 不去动下面的抽屉与选择条（否则一次 Esc 连关三层）。
        var mask = $('#confirmMask');
        if (mask && !mask.hidden) { closeConfirm(false); return; }
        // 选择条盖在页面之上时优先关它，别把下面的抽屉一起关掉
        if (pickerCtx) { closePicker(); return; }
        closeDrawer();
        return;
      }

      // 按 / 聚焦当前页的搜索框（在输入框里打字时不抢焦点）
      if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        var tag = (event.target.tagName || '').toLowerCase();
        var typing = tag === 'input' || tag === 'textarea' || tag === 'select' ||
          event.target.isContentEditable;
        if (typing) return;
        if ($('#drawer').classList.contains('open')) return;
        var box = currentSearchInput();
        if (!box) return;
        event.preventDefault();
        box.focus();
        if (box.select) box.select();
      }
    });

    // 后台标签页不轮询；切回前台时若已超期立刻补刷
    document.addEventListener('visibilitychange', onVisibilityChange);

    // 浏览器前进 / 后退与深链：解析 #view 或 #settings/<tab>。
    // 旧 hash（#notifications 等）在这里一次性重定向，不留死链。
    window.addEventListener('hashchange', function () {
      var parsed = parseHash(location.hash);
      if (parsed.legacy) {
        // 用 replace 改写地址栏，不往历史里再塞一条
        try {
          history.replaceState(null, '', '#' + viewHash('settings', parsed.tab));
        } catch (e) { /* 忽略 */ }
      }
      if (!parsed.view) return;
      if (!Object.prototype.hasOwnProperty.call(VIEW_TITLES, parsed.view)) return;
      if (state.view === parsed.view) {
        // 同一个视图内切设置分区：只重绘分区，不重拉整页
        if (parsed.view === 'settings' && parsed.tab && parsed.tab !== state.setTab) {
          state.setTab = parsed.tab;
          renderSettings();
          paintPageTitle();
        }
        return;
      }
      setView(parsed.view, parsed.tab);
    });

    // 标签条用事件委托绑一次，避免每次重绘都要重新绑
    $('#view').addEventListener('click', function (event) {
      var tabBtn = event.target.closest('[data-set-tab]');
      if (tabBtn) { setSettingsTab(tabBtn.dataset.setTab); return; }
      var fnkBtn = event.target.closest('[data-fnk-tab]');
      if (fnkBtn) setFnkTab(fnkBtn.dataset.fnkTab);
    });

    // 升级遮罩：「立即重新加载」与超时后的手动兜底
    var upReloadBtn = $('#upReload');
    if (upReloadBtn) upReloadBtn.addEventListener('click', function () { location.reload(); });

    // 新版本提示条上的三个动作
    var bannerDetail = $('#upBannerDetail');
    if (bannerDetail) bannerDetail.addEventListener('click', function () {
      openUpdateSection();
    });
    var bannerInstall = $('#upBannerInstall');
    if (bannerInstall) bannerInstall.addEventListener('click', function () {
      startUpgrade(bannerInstall);
    });
    var bannerClose = $('#upBannerClose');
    if (bannerClose) bannerClose.addEventListener('click', dismissUpdateBanner);

    // 更新失败条的两个动作：跳设置页看详情 / 单独关掉这一条
    var failDetail = $('#upFailDetail');
    if (failDetail) failDetail.addEventListener('click', function () { openUpdateSection(); });
    var failClose = $('#upFailClose');
    if (failClose) failClose.addEventListener('click', dismissUpdateFail);

    // 站内确认框
    var confirmOk = $('#confirmOk');
    if (confirmOk) confirmOk.addEventListener('click', function () { closeConfirm(true); });
    var confirmCancel = $('#confirmCancel');
    if (confirmCancel) confirmCancel.addEventListener('click', function () { closeConfirm(false); });
    var confirmMask = $('#confirmMask');
    if (confirmMask) confirmMask.addEventListener('click', function (event) {
      // 点遮罩本身 = 取消（点在框内不关）
      if (event.target === confirmMask) closeConfirm(false);
    });
    // 页面开着时每 30 分钟查一次新版本；visibilitychange 变可见且已过期时补查
    updateTimer = setInterval(onUpdateTick, 60000);

    /* 顶栏刷新做成和另外三个面板一样的图标按钮：图标本身要在页面就绪后注入，
     index.html 里只留一个空的 span 当容器。 */
  var refreshIconBox = $('#btnRefreshIcon');
  if (refreshIconBox && !refreshIconBox.firstChild) {
    refreshIconBox.innerHTML = REFRESH_ICON;
  }
  $('#btnRefresh').addEventListener('click', function () { refresh(true); });
    $('#btnReload').addEventListener('click', function (event) { doService('reload', event.currentTarget); });
    $('#btnTheme').addEventListener('click', function () {
      var order = ['auto', 'dark', 'light'];
      var next = order[(order.indexOf(currentTheme()) + 1) % order.length];
      applyTheme(next);
      toast(t('common.themeSuffix') + THEME_LABELS[next], 'ok', 'flash');
      if (state.prefs) {
        state.prefs.theme = next;
        api('prefs', { method: 'PUT', body: { prefs: { theme: next } } }).catch(function () {});
      }
    });

    // 中英文切换：点一下在 zh / en 之间切
    $('#btnLang').addEventListener('click', function () {
      if (!window.I18N) return;
      var next = I18N.currentLang() === 'zh' ? 'en' : 'zh';
      I18N.setLang(next);
      repaintForLang();
      toast(t('common.langSwitchToast'), 'ok', 'flash');
    });
  }

  // 侧栏底部两个图标按钮与版本行前的图标：一次画齐，切语言时不用重画
  // （它们是纯图形，没有随语言变化的文案）。
  function paintSideIcons() {
    var langIcon = $('#langIcon');
    if (langIcon) langIcon.innerHTML = LANG_ICON;
    var verIcon = $('#verIcon');
    if (verIcon) verIcon.innerHTML = GLOBE_ICON;
    applyCollapseButton(readCollapsed());
  }

  // 语言按钮的悬停提示与 <html lang>：切换语言后要刷新
  function paintLangTag() {
    if (!window.I18N) return;
    var lang = I18N.currentLang();
    var langBtn = $('#btnLang');
    if (langBtn) {
      var label = lang === 'zh' ? t('common.langZh') : t('common.langEn');
      langBtn.title = label;
      langBtn.setAttribute('aria-label', label);
    }
    var themeBtn = $('#btnTheme');
    if (themeBtn) {
      themeBtn.title = t('common.themeTip', { theme: THEME_LABELS[currentTheme()] || THEME_LABELS.auto });
      themeBtn.setAttribute('aria-label', themeBtn.title);
    }
    var verLine = $('#verLine');
    if (verLine && !verLine.title) verLine.title = 'Fail2ban';
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  }

  // 外壳里的静态文案（侧栏导航、顶栏按钮、抽屉标题）写在 index.html 里，
  // 不在 app.js 的字符串里，所以按 data-i18n 标记统一回填。
  function paintStaticI18n() {
    var nodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      var key = node.getAttribute('data-i18n');
      if (!key) continue;
      var text = t(key);
      if (text && text !== key) node.textContent = text;
    }
    /* 纯图标按钮没有文字可填，文案挂在 title / aria-label 上。
       顶栏那个刷新就是这种 —— 不单独回填，切语言后提示会一直停在中文。 */
    var titled = document.querySelectorAll('[data-i18n-title]');
    for (var j = 0; j < titled.length; j += 1) {
      var tNode = titled[j];
      var tKey = tNode.getAttribute('data-i18n-title');
      if (!tKey) continue;
      var tText = t(tKey);
      if (tText && tText !== tKey) {
        tNode.setAttribute('title', tText);
        tNode.setAttribute('aria-label', tText);
      }
    }
  }

  // 切语言后把所有由 JS 渲染的文案重刷一遍：页面标题、侧栏导航、当前视图。
  function repaintForLang() {
    paintLangTag();
    paintStaticI18n();
    // 两条横幅（新版本提示 / 更新失败）的文案是 JS 填的，不在 data-i18n 的
    // 覆盖范围内，切语言要自己重画一遍。
    paintUpdateBanner();
    paintUpdateFail();
    // 徽章文字带 data-i18n（服务状态还没取到时显示「检测中…」），
    // 静态回填会把它改回「检测中…」，所以取到过状态时要再按状态重刷一次，
    // 否则切个语言，徽章上写的「运行中」就变回「检测中…」了。
    updateBadge();
    paintPageTitle();
    applySidebarPref((state.prefs && state.prefs.sidebar) || 'auto');
    applyTheme(currentTheme());
    render();
  }

  function boot() {
    applyTheme(currentTheme());
    applyDensity('comfortable');
    applySidebarPref('auto');
    paintSideIcons();
    paintLangTag();
    paintStaticI18n();
    // 首屏还原：#jails / #settings/notify / 旧 #notifications 都要能落到正确位置
    var parsed = parseHash(location.hash);
    if (parsed.legacy) {
      try {
        history.replaceState(null, '', '#' + viewHash('settings', parsed.tab));
      } catch (e) { /* 忽略 */ }
    }
    if (parsed.view && Object.prototype.hasOwnProperty.call(VIEW_TITLES, parsed.view)) {
      state.view = parsed.view;
      if (parsed.view === 'settings' && SET_TABS.indexOf(parsed.tab) >= 0) {
        state.setTab = parsed.tab;
      }
      Array.prototype.forEach.call($('#tabs').children, function (btn) {
        btn.classList.toggle('active', btn.dataset.view === state.view);
      });
      paintPageTitle();
    }
    // 面板不再需要登录，直接进主界面；只读会话信息用于版本号回落显示
    api('session').then(function (session) {
      state.session = session;
    }).catch(function () { /* 取不到会话不影响进入 */ })
      .then(enterApp)
      .then(function () {
        // 侧栏「更新」红点：读缓存（不发网络），再节流补一次真实检查
        // 更新失败条不在这里画：它是本会话里发生过失败才出现的，页面刚加载时
        // 没有失败可显示（重新载入后 state.update.failText 本来就是空的）。
        return api('update').then(function (info) {
          state.update.info = info;
          state.update.lastCheckAt = Date.now();
          paintUpdateDot();
          paintUpdateBanner();
        }).catch(function () { /* 更新接口不可用不影响主流程 */ });
      });
  }

  // 被飞牛桌面以 iframe 嵌入时收紧布局，独立页面打开则保持宽松边距
  if (window.self !== window.top) {
    document.documentElement.classList.add('embedded');
  }

  bind();
  boot();
})();

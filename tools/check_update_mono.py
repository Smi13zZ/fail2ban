#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""升级遮罩阶段收敛规则的静态闸门（Fail2ban）。

  1. 阶段只允许前进（UP_PHASE_ORDER）
  2. 单调性只在同一 attempt 内成立
  3. 不拿安装响应体绘制进度（install() 的返回体没有 done/total）

用法：python3 tools/check_update_mono.py
"""
import io
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
APP_JS = os.path.join(REPO, "src", "pkg", "fn-fail2ban", "app", "web", "app.js")


def main():
    src = io.open(APP_JS, encoding="utf-8").read()
    fails = []

    if "UP_PHASE_ORDER" not in src:
        fails.append("规则 1 缺少阶段顺序表 UP_PHASE_ORDER")
    if not re.search(r"checking\s*:\s*0", src):
        fails.append("规则 1 顺序表里没有 checking: 0")
    if "nextRank < prevRank" not in src:
        fails.append("规则 1 缺少「后退快照丢弃」")
    if "state.update.monoAttempt" not in src:
        fails.append("规则 3 缺少 attempt 基线")
    if not re.search(r"attempt !== state\.update\.monoAttempt", src):
        fails.append("规则 3 缺少「attempt 变了就重置」")
    # 安装响应不得用于绘制进度
    if re.search(r"if \(data && data\.phase\) paintUpProgress\(data\)", src):
        fails.append("规则 3 仍在用安装响应里的 phase 绘制进度")
    if "update.installingReady" not in src:
        fails.append("缺少安装阶段文案")
    if "update.phaseVerify" not in src:
        fails.append("缺少校验阶段文案")

    if fails:
        for f in fails:
            print("FAIL", f)
        return 1

    if not check_notes_and_log(src):
        return 1

    extra = check_indeterminate_and_verline()
    if extra:
        for item in extra:
            print("FAIL", item)
        return 1

    # 收尾不能只靠 location.reload()：手机 App 的 webview 会静默拦下它，
    # 而按钮原先只在探测失败时才出现 —— 两段代码凑成死局，遮罩永远停着。
    extra = check_reload_fallback(src)
    if extra:
        for item in extra:
            print("FAIL", item)
        return 1

    extra = check_assets_removed()
    if extra:
        for item in extra:
            print("FAIL", item)
        return 1

    extra = check_install_icon()
    if extra:
        for item in extra:
            print("FAIL", item)
        return 1

    extra = check_proxy_wiring()
    if extra:
        for item in extra:
            print("FAIL", item)
        return 1

    extra = check_icon_rounded()
    if extra:
        for item in extra:
            print("FAIL", item)
        return 1

    print("OK   升级遮罩阶段收敛规则齐备")
    return 0


def check_icon_rounded():
    """图标必须是带 alpha 的圆角图（四角透明）。

    应用中心用深色底。母版是方形白底、四角不透明，打出来就是一块白瓦片，
    与其它面板的圆角图标明显不同 —— 用户就是这么发现问题的。
    修法是重绘时叠圆角遮罩，所以这里直接查产物的 alpha 通道。

    顺带查三档不同尺寸：1256/64/16 都要圆，只修大图会在小瓦片上露馅。
    """
    fails = []
    pkg = os.path.join(REPO, "src", "pkg", "fn-fail2ban")
    targets = [
        (os.path.join(pkg, "ICON.PNG"), 64),
        (os.path.join(pkg, "ICON_256.PNG"), 256),
        (os.path.join(pkg, "app", "ui", "images", "icon_64.png"), 64),
        (os.path.join(pkg, "app", "ui", "images", "icon_16.png"), 16),
    ]
    try:
        from PIL import Image
    except ImportError:
        return ["没有 Pillow，无法核对图标圆角"]

    for path, size in targets:
        rel = os.path.relpath(path, REPO)
        if not os.path.isfile(path):
            fails.append("缺少 %s" % rel)
            continue
        im = Image.open(path)
        if im.mode != "RGBA":
            fails.append("%s 不是 RGBA（%s：方形白底会显示成一块白瓦片）"
                         % (rel, im.mode))
            continue
        px = im.convert("RGBA").load()
        w, h = im.size
        corners = [px[0, 0], px[w - 1, 0], px[0, h - 1], px[w - 1, h - 1]]
        if any(c[3] > 8 for c in corners):
            fails.append("%s 四角不透明（alpha=%s），不是圆角"
                         % (rel, [c[3] for c in corners]))
            continue
        # 圆角半径：沿左上角对角线找第一个不透明点，r = i / (1 - 1/√2)
        alpha = im.convert("RGBA").split()[3]
        ap = alpha.load()
        diag = None
        for i in range(min(w, h)):
            if ap[i, i] > 127:
                diag = i
                break
        if diag is None:
            fails.append("%s 全是透明的？" % rel)
            continue
        r = diag / (1 - 1 / 2 ** 0.5)
        ratio = r / float(min(w, h))
        if not (0.18 <= ratio <= 0.32):
            fails.append("%s 圆角比例 %.2f 偏离兄弟图标（约 0.24）" % (rel, ratio))

    return fails


def check_install_icon():
    """「一键更新」按钮必须带下载图标，且与「检查更新」的图标同档。

    截图里两个按钮并排时，左边检查更新有刷新图标、右边一键更新是空的，
    看着像没做完。两个入口都要有：设置页更新卡、顶部提示条。

    两条容易踩的坑，断言里都盯着：
      1. 横幅按钮的文字如果写成 `install.textContent = ...`，会把刚加的图标
         整个替换掉 —— 必须文字单独一个 span，只改那个 span。
      2. 图标尺寸要靠 .btn .ic 的 16px，不能各写各的，否则并排不一样粗。
    """
    fails = []
    web = os.path.join(REPO, "src", "pkg", "fn-fail2ban", "app", "web")
    app = io.open(os.path.join(web, "app.js"), encoding="utf-8",
                  errors="replace").read()
    html = io.open(os.path.join(web, "index.html"), encoding="utf-8",
                   errors="replace").read()

    # 必须真的有定义，不能只在别处引用某个同名变量
    if not re.search(r"var\s+DOWNLOAD_ICON\s*=", app):
        fails.append("app.js 缺少 DOWNLOAD_ICON 定义")
    # 更新卡上的按钮：图标 span + 文字
    if "data-act=\"update-install\"" not in app:
        fails.append("找不到更新卡的「一键更新」按钮")
    else:
        i = app.find('data-act="update-install"')
        seg = app[i:i + 260]
        if "DOWNLOAD_ICON" not in seg:
            fails.append("更新卡的「一键更新」没有下载图标")
        if 'class="ic"' not in seg:
            fails.append("更新卡的图标缺 .ic 容器（尺寸会塌）")

    # 横幅：静态结构里要有文字 span。
    # 横幅那个「一键更新」不再带图标 —— 横幅本就窄，图标会把文字挤到换行，
    # 这一排里也已经有「查看详情」这个动作。卡片里那个按钮仍然带图标
    # （上面那条检查管着它），两者定位不同，不再要求横幅也有图标占位。
    if "upBannerInstallLabel" not in html:
        fails.append("横幅「一键更新」缺文字 span")
    if "upBannerInstallIcon" in html:
        fails.append("横幅「一键更新」又加回图标了（这一排不该带图标）")

    # 横幅重绘：不能再直接写按钮的 textContent
    if re.search(r"\$\('#upBannerInstall'\)\.textContent", app) or \
            "install.textContent = t('update.install')" in app:
        fails.append("横幅重绘仍在写按钮的 textContent（图标会被抹掉）")
    if "upBannerInstallIcon" in html and \
            "installIcon.innerHTML = DOWNLOAD_ICON" not in app:
        fails.append("横幅图标没有被填充")

    return fails


def check_notes_and_log(src):
    """Release 正文渲染、安装日志、底部图标尺寸、重复 toast。

    这几条都是用户投诉或自踩之后补上的：
      1. Release 正文经 md.js 渲染（原先只做 esc，Markdown 原样显示）
      2. index.html 引入 md.js
      3. 安装日志只在失败时展开
      4. 装完不再弹第二条 toast（遮罩里已经有同一句话）
      5. 侧栏底部图标 18px / 1.8 描边，不再被 16px 那条规则压小
    """
    fails = []
    web = os.path.join(REPO, "src", "pkg", "fn-fail2ban", "app", "web")

    html_path = os.path.join(web, "index.html")
    html = io.open(html_path, encoding="utf-8").read() if os.path.isfile(html_path) else ""
    css_path = os.path.join(web, "style.css")
    css = io.open(css_path, encoding="utf-8").read() if os.path.isfile(css_path) else ""

    if "renderNotes" not in src:
        fails.append("Release 正文没有走 Markdown 渲染（缺少 renderNotes）")
    # 定义存在但调用点被换回 esc() 同样等于没渲染，所以查调用点。
    # 不能只认 `renderNotes(info.notes)`：调用点现在传的是先挑过 notes_md 的
    # 局部变量（走发布订阅源兜底时 notes 是被摊平的纯文本，直接用它渲染等于
    # 丢排版）。这里认「有 renderNotes(...) 调用」，并额外确认正文确实来自
    # notes_md 回退到 notes 的那一步。
    if "renderNotes(" not in src:
        fails.append("更新页没有调用 renderNotes（正文退回纯转义）")
    if "notes_md" not in src:
        fails.append("正文没有优先取 notes_md（会丢掉发布说明的排版）")
    if html and "md.js" not in html:
        fails.append("index.html 没有引入 md.js")
    if not os.path.isfile(os.path.join(web, "md.js")):
        fails.append("缺少 web/md.js")

    if "state.update.installLog" not in src:
        fails.append("前端没有收下安装日志（state.update.installLog）")
    if "upinstalllog" not in src:
        fails.append("更新页没有安装日志块")

    # 装完的 toast：整个 finishUpgrade 都不该再弹「已更新到」——
    # 遮罩里已经写了同一句话。超时后才发现其实装成的那条分支也已改成留在遮罩上，
    # 所以这里可以直接对整个函数查。
    idx = src.find("function finishUpgrade(")
    if idx >= 0:
        brace = src.find("{", idx)
        depth = 0
        end = len(src)
        for i in range(brace, len(src)):
            if src[i] == "{":
                depth += 1
            elif src[i] == "}":
                depth -= 1
                if depth == 0:
                    end = i + 1
                    break
        body = src[idx:end]
        if re.search(r"toast\(t\(['\"]update\.done", body):
            fails.append("finishUpgrade 仍在弹 toast（遮罩已显示同一句话）")

    # 底部图标尺寸：允许的写法是 .sidebar-foot .icon-btn svg 18px + 1.8 描边
    if css:
        if not re.search(r"\.sidebar-foot \.icon-btn svg\s*\{[^}]*width:\s*18px", css):
            fails.append("侧栏底部图标没有统一成 18px")
        if not re.search(r"\.sidebar-foot \.icon-btn svg\s*\{[^}]*stroke-width:\s*1\.8", css):
            fails.append("侧栏底部图标没有统一成 1.8 描边")
        # 那条把底部图标压成 16px 的规则必须不再作用于 .icon-btn
        m = re.search(r"\.sidebar-foot button svg\s*\{[^}]*\}", css)
        if m and "16px" in m.group(0):
            fails.append(".sidebar-foot button svg 仍在压 16px（会盖掉 .icon-btn 的 18px）")

    # 后端清洗转圈帧
    py = os.path.join(REPO, "src", "pkg", "fn-fail2ban", "app", "bin", "installer.py")
    back = io.open(py, encoding="utf-8").read() if os.path.isfile(py) else ""
    if "clean_install_log" not in back:
        fails.append("后端没有 clean_install_log（转圈帧会原样进界面）")
    elif "clean_install_log(text)" not in back:
        fails.append("_tail 没有调用 clean_install_log")

    for f in fails:
        print("FAIL", f)
    return not fails


def check_indeterminate_and_verline():
    """不确定态进度条 + 版本行图标对齐。

    两条都是「实测过才定下来的数值」，删掉会以同样的形态回来：

    1. 遮罩在检查 / 校验 / 安装阶段没有可测总量，原先显示一句静态的
       「准备中…」。它看不出「还在动」，而且与上方阶段文字
       （「安装包已就绪，正在重启服务…」）语义打架。改成一条来回流动的
       条，颜色取 var(--primary) —— 浅色主题近黑、深色主题近白，自动反色。
    2. 版本行的地球图标与版本文字：flex 的 align-items:center 对齐的是
       行盒，而数字墨迹偏上、默认行高又比字形高小半行，实测图标低
       2.0–2.3px。收窄行高 + 图标上移 1px 后降到 0.0–0.33px。
    """
    fails = []
    css_path = os.path.join(REPO, "src", "pkg", "fn-fail2ban", "app", "web", "style.css")
    css = io.open(css_path, encoding="utf-8").read() if os.path.isfile(css_path) else ""
    if not css:
        fails.append("找不到 style.css，无法核对遮罩样式")
    

    # 1) 不确定态：必须有 .upprog.indeterminate 与流动动画
    #    这里一律用「选择器 + 大括号 + 关键声明」精确匹配。
    #    裸子串会把 @media 里的 .upprog.indeterminate .upprog-flow 也算进来，
    #    删掉主规则后仍然判过 —— 变异测试抓过这个洞。
    if not re.search(r"\.upprog\.indeterminate\s*\{[^}]*\}", css):
        fails.append("缺少 .upprog.indeterminate 规则（不确定态退回静态文字）")
    if not re.search(r"\.upprog\.indeterminate\s+\.upprog-flow\s*\{[^}]*\}", css):
        fails.append("缺少 .upprog-flow 规则（那条流动的亮条）")
    if not re.search(r"@keyframes\s+upprogFlow\s*\{", css):
        fails.append("缺少 upprogFlow 动画（条不会动，等于还是静态）")
    # 动画必须真的被挂到流动条上
    m = re.search(r"\.upprog\.indeterminate\s+\.upprog-flow\s*\{([^}]*)\}", css)
    if m and "animation" not in m.group(1):
        fails.append(".upprog-flow 没有挂动画")
    # 颜色必须走主题变量，不能写死蓝色或黑色
    if m:
        body = m.group(1)
        if "var(--primary)" not in body:
            fails.append("不确定条没有用 var(--primary)（夜间模式不会反色）")
        for hard in ("#3b82f6", "#2563eb", "#000", "#111", "rgb(0, 0, 0)"):
            if hard in body:
                fails.append("不确定条写死了颜色 %s（夜间模式不会反色）" % hard)
    # 关掉动效时必须退回静止条，不能继续动
    # 同样要精确到「那条 reduced-motion 媒体查询里确实改了 .upprog-flow」
    rm = re.search(r"@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{"
                   r"[\s\S]{0,400}?\.upprog-flow[\s\S]{0,200}?\}", css)
    if not rm:
        fails.append("缺少 prefers-reduced-motion 兜底（前庭敏感用户会不适）")
    elif "animation: none" not in rm.group(0):
        fails.append("reduced-motion 兜底里没有关掉动画")

    # 2) 版本行对齐
    #    这一条踩过两次，两次都是「看着齐了、换个字就不齐」：
    #    a) 只对齐墨迹中线：中线确实重合，但 14px 的地球墨迹比文字高 3.6px，
    #       上下各超出近 2px，看着像图标沉下去；
    #    b) 换成固定补偿 translateY(-1.5px)：那个像素值是照一种等宽字标定的，
    #       换一种等宽字，数字墨迹从 8.17px 变 8.71px，偏移立刻失准（实测偏 1.12px）。
    #    现在要求：对齐基线，尺寸与偏移一律用 em，并且禁止固定像素尺寸。
    if not re.search(r"\.ver-line\s*\{[^}]*line-height:\s*16px", css):
        fails.append("版本行没有 line-height: 16px（行盒比字形高小半行，图标会偏）")
    if not re.search(r"\.ver-line\s*\{[^}]*align-items:\s*baseline", css):
        fails.append("版本行没有 align-items: baseline（固定像素补偿会随字体失准）")
    rules = re.findall(r"\.ver-line\s+svg\s*\{([^}]*)\}", css)
    if not rules:
        fails.append("找不到 .ver-line svg 规则")
    else:
        if not any("em" in b and "translateY(" in b for b in rules):
            joined = " | ".join(b.strip()[:70] for b in rules)
            fails.append("版本行图标尺寸/偏移没用 em（换一种字就会偏：%s）" % joined)
        # 固定像素是那两次出错的共同形态，抓死它
        fixed = [b for b in rules
                 if re.search(r"(?:^|[;{\s])(?:width|height|flex)\s*:\s*[\d.]+px", b)]
        if fixed:
            fails.append("版本行图标写回了固定像素尺寸（%s）" % fixed[0].strip()[:70])
    # 图标盒子的尺寸也必须用 em：只改 svg、不改盒子，盒子仍按固定 px 占位，
    # 图标会被挤在中间，居中对齐时又回到「看着偏」的老问题。
    ic_rules = re.findall(r"\.ver-line\s+\.ic\b[^{]*\{([^}]*)\}", css)
    if not any("em" in b for b in ic_rules):
        fails.append("版本行图标盒子的尺寸没用 em（只改 svg 不够）")

    # 3) 「检查更新」按钮的旋转图标
    #    检查是一段持续状态，图标要一直转；用 animation 而不是 transition。
    # 注意两个坑（都是变异测试抓出来的）：
    #   a) reduced-motion 里也有一条同选择器的 `{ animation: none; }`，
    #      用单次 search 会先命中它，主规则删掉也能过 —— 必须要求动画名是 checkSpin。
    #   b) 关键帧用 `in` 做子串判断，改名成 checkSpinXX 仍是前缀，必须正则 + 边界。
    spin_rules = re.findall(r"\.btn\s+\.ic\.spinning\s+svg\s*\{([^}]*)\}", css)
    if not any("checkSpin" in b and "animation" in b for b in spin_rules):
        fails.append("检查按钮缺少 .btn .ic.spinning 的 checkSpin 旋转动画")
    if not re.search(r"@keyframes\s+checkSpin\s*\{", css):
        fails.append("缺少 checkSpin 关键帧（图标不会转）")
    # 关掉动效时要退回静止，不能一直转
    if not re.search(r"prefers-reduced-motion[\s\S]{0,400}?spinning[\s\S]{0,200}?animation:\s*none",
                     css):
        fails.append("缺少 spinning 的 reduced-motion 兜底")


    # 4) 按钮图标容器必须有显式尺寸
    #    有的产品的图标是 <svg viewBox="0 0 24 24"> 不带 width/height 属性，
    #    尺寸全靠 CSS；没有这条规则会塌成 0，按钮上只剩文字。
    if not re.search(r"\.btn\s+\.ic\s*\{[^}]*width:\s*16px", css):
        fails.append("缺少 .btn .ic 的显式尺寸（图标宽度会塌成 0）")


    fails.extend(check_app_shell(css))

    return fails


def check_reload_fallback(src):
    """收尾不能只靠 location.reload()。

    生产机实际踩到过：升级装完了、面板也回来了，遮罩却一直停在
    「已更新到 vX，正在刷新…」，而且没有任何可点的东西。

    原因是那两段代码凑成了死局：
      * reloadWhenBack 探到 meta 通了就只调 location.reload()；
      * 「立即重新加载」按钮只在**探测失败**的分支里放出来。

    飞牛手机 App 的 webview 里 location.reload() 可能被静默拦下 ——
    不报错、不跳转，try/catch 也兜不住（它「成功」返回了，只是没生效）。
    于是探测成功 + 刷新被拦这个组合，正好落在两条分支中间的缝里：
    既没刷新，也没有按钮。

    所以要守住三件事：
      1. 探测成功时必须先做一件不依赖浏览器跳转的事（原地收尾），
         不能把「让用户看到新版本」全押在 reload 上；
      2. 「立即重新加载」按钮不能只在失败分支里出现；
      3. 接口返回 200 但响应体不是 JSON 时按失败处理 —— 网关在服务重启
         那几秒会甩一个 9 字节的空壳，原样返回 null 会被当成
         「接口通了、只是版本没变」，遮罩同样会一直挂着。
    """
    fails = []

    # 1) 必须存在原地收尾这条路径
    if "function settleInPlace(" not in src:
        fails.append("缺少 settleInPlace()：收尾时没有不依赖页面刷新的兜底，"
                     "手机 App 里刷新被拦就永远停在遮罩上")
    else:
        body = src.split("function settleInPlace(", 1)[1].split("\n  }", 1)[0]
        for piece, why in (
                ("closeUpOverlay()", "没把遮罩收起来"),
                ("refresh(", "没有重新拉一遍数据（页面数据还是旧的）"),
        ):
            if piece not in body:
                fails.append("settleInPlace() 里%s" % why)

    # 2) 探测成功那条分支必须调它
    #    签名允许带参数：现在要把刚探到的 meta 收下再收尾（state.meta 还是
    #    升级前的旧快照，直接比版本号会得出「没变」，完成提示永远不出现）。
    m = re.search(r"api\('meta',\s*\{\s*timeout:\s*3000\s*\}\)\.then\(function\s*\(\s*\w*\s*\)\s*\{"
                  r"([\s\S]{0,600}?)\}\)\.catch", src)
    if not m:
        fails.append("找不到 reloadWhenBack 里探测 meta 的那段（结构变了，闸门需同步）")
    elif "settleInPlace()" not in m.group(1):
        fails.append("探测成功时没有先 settleInPlace() —— 只调 reload 的话，"
                     "刷新被拦就什么都不发生")

    # 3) 按钮不能只在失败分支里放出来
    if "function showReloadButton(" not in src:
        fails.append("缺少 showReloadButton()：按钮的出现条件散落在分支里，"
                     "容易又变成「只有失败才给出口」")
    else:
        # 探测成功分支里也要给出口（reload 被拦时它是唯一的按钮）
        then_part = m.group(1) if m else ""
        if then_part and "showReloadButton()" not in then_part \
                and "settleInPlace()" not in then_part:
            fails.append("探测成功分支里既没有原地收尾也没有按钮")

    # 4) 200 但非 JSON 必须当失败
    if not re.search(r"if\s*\(\s*data\s*===\s*null\s*\)", src):
        fails.append("api() 没有把「200 但响应体不是 JSON」当失败 —— "
                     "网关在服务重启那几秒会返回一个空壳，会被误判成"
                     "「接口通了、版本没变」，遮罩一直挂着")

    # 5) 指引文案不能提到遮罩里的按钮
    #
    # settleInPlace() 里先 closeUpOverlay() 再 toast()，那个「立即重新加载」
    # 按钮长在遮罩里，弹提示时它已经跟着遮罩一起收起来了。文案里写
    # 「点下面的立即重新加载」等于指一个看不见的东西 —— 比不给指引更糟。
    i18n_p = os.path.join(REPO, "src", "pkg", "fn-fail2ban", "app", "web", "i18n.js")
    if os.path.isfile(i18n_p):
        i18n = io.open(i18n_p, encoding="utf-8", errors="replace").read()
        for key in ("update.doneInPlace",):
            m2 = re.search(r'"%s"\s*:\s*"((?:[^"\\]|\\.)*)"' % re.escape(key), i18n)
            if not m2:
                fails.append("找不到词条 %s" % key)
                continue
            value = m2.group(1)
            for bad, why in (
                    ("立即重新加载", "遮罩已收起，按钮不可见"),
                    ("右上角", "按钮不在右上角，它在遮罩框底部居中"),
            ):
                if bad in value:
                    fails.append("%s 的文案提到了「%s」—— %s。"
                                 "这条提示出现时遮罩已经收起，指引等于指向空处"
                                 % (key, bad, why))

    return fails


def check_assets_removed():
    """更新页不再显示 Release 的安装包清单。

    这块渲染的是 Release 资产，走发布订阅源那条路径拿不到字节数，
    每次都印一行「大小未知」，没有信息量。已整体删除（函数、样式、词条），
    不是用样式藏起来 —— 藏起来的东西没人记得它还在。
    """
    fails = []
    web = os.path.join(REPO, "src", "pkg", "fn-fail2ban", "app", "web")
    app = io.open(os.path.join(web, "app.js"), encoding="utf-8",
                  errors="replace").read()
    css_p = os.path.join(web, "style.css")
    css = (io.open(css_p, encoding="utf-8", errors="replace").read()
           if os.path.isfile(css_p) else "")
    i18n_p = os.path.join(web, "i18n.js")
    i18n = (io.open(i18n_p, encoding="utf-8", errors="replace").read()
            if os.path.isfile(i18n_p) else "")

    if "updateAssetsHtml" in app:
        fails.append("app.js 里还留着 updateAssetsHtml（安装包区块没删干净）")
    for cls in (".assetlist", ".assetrow"):
        if cls in css:
            fails.append("style.css 里还留着 %s（应为整体删除，不是藏起来）" % cls)
    for key in ("update.assets", "update.sizeUnknown"):
        if '"%s"' % key in i18n:
            fails.append("i18n.js 里还留着 %s 词条" % key)

    # 别把整页删空：发布说明与基本信息必须还在
    for key in ("update.notes", "update.repo", "update.checkedLabel"):
        if '"%s"' % key not in i18n:
            fails.append("i18n.js 缺少 %s（删除安装包区块时误删了别的内容）" % key)

    return fails


def check_proxy_wiring():
    """更新代理与 Token 必须从 prefs.json 读，不能从 notifications.json 读。

    这两份配置是分开的两个文件：代理和 token 存在 prefs.json 的 updateProxy /
    updateToken 里，notifications.json 只放通知渠道。启动时从 notify 那边取，
    拿到的是永远的空串 —— 保存后当场能用（那条路径走 prefs），一旦重启就静默
    退回直连，用户以为「代理没生效」，日志里也一个字都不说。
    """
    fails = []
    server_p = os.path.join(REPO, "src", "pkg", "fn-fail2ban", "app", "bin",
                            "server.py")
    src = io.open(server_p, encoding="utf-8", errors="replace").read()

    # 启动路径：代理与 token 都必须是 store.load_prefs()（prefs.json）
    if re.search(r'notify\.load_settings\(\)[^\n]*get\(\s*["\']update_proxy', src):
        fails.append("启动时从 notify.load_settings() 读 update_proxy —— "
                     "notifications.json 里没有这个键，重启后代理会静默失效")
    if re.search(r'notify\.load_settings\(\)[^\n]*get\(\s*["\']updateToken', src):
        fails.append("启动时从 notify.load_settings() 读 updateToken —— 同上")

    # 必须至少有一次「从 prefs 读代理并装到 update 模块上」
    if not re.search(r'load_prefs\(\)[^\n]*get\(\s*["\']updateProxy', src):
        fails.append("启动时没有从 store.load_prefs() 读 updateProxy，"
                     "代理在重启后会丢失")

    # 保存路径也必须用 prefs 的键名，两边键名不一致等于写进另一个文件
    if re.search(r'prefs\.get\(\s*["\']update_proxy', src):
        fails.append("保存路径用了 update_proxy（下划线）—— prefs.json 里的键是 "
                     "updateProxy，写进去也不会被读回来")

    return fails


def check_app_shell(css):
    """应用壳式布局：文档高度必须固定为视口高度。

    宿主按文档高度给应用框定尺寸，而外壳的 `min-height: 100vh` 又让文档随内容
    长高 —— 两者互相喂，框越撑越高，钉在 100vh 底边的侧栏底部被推出屏幕，
    概览页只剩上方一小块内容、下面一大片空白。

    实测（403x1155 视口）修复前各页文档高度：统计 4313 / 网络诊断 1974 /
    概览 1603 —— 分别 3.7 / 1.7 / 1.4 屏；修复后全部等于 1155。

    四条规则缺一不可，任一条缺失都会让文档重新长高：
      1. html, body 不能滚动（否则文档本身就能比视口高）
      2. 外壳用 height 而不是 min-height —— min-height 正是那个放大器
      3. 主栏的 min-height:0 —— flex 子项默认 min-height:auto 会拒绝缩小
      4. 内容区承担滚动，同样要 min-height:0
    """
    fails = []

    # 1) html, body 锁滚动
    rules = re.findall(r"html,\s*body\s*\{([^}]*)\}", css)
    if not rules:
        fails.append("找不到 html, body 规则")
    elif not any(re.search(r"overflow:\s*hidden", b) for b in rules):
        fails.append("html, body 没有 overflow: hidden（文档自己就能比视口高）")

    # 2) 外壳固定高度
    shell = re.findall(r"\.app\.ready\s*\{([^}]*)\}", css)
    if not shell:
        fails.append("找不到 %s 规则" % '.app.ready')
    else:
        body = " ".join(shell)
        if not re.search(r"(?<![-\w])height:\s*100vh", body):
            fails.append("%s 没有固定 height: 100vh（壳会随内容长高）" % '.app.ready')
        if re.search(r"min-height:\s*100vh", body):
            fails.append("%s 用回了 min-height: 100vh —— 那正是把页面越撑越长的原因"
                         % '.app.ready')
        if not re.search(r"min-height:\s*0", body):
            fails.append("%s 缺少 min-height: 0（会被内容顶高）" % '.app.ready')

    # 3) 主栏 min-height:0 —— 滚动容器是 .content 那层（新版提示条/失败条挂在它
    #    里面，跟着内容滚走）。它既是 flex 子项又自己滚动，所以 min-height:0 与
    #    overflow-y:auto 都必须落在 .content 上。
    main = re.findall(r"(?<![-\w.])\.content\s*\{([^}]*)\}", css)
    if not main:
        fails.append("找不到 %s 规则" % '.content')
    else:
        if not any(re.search(r"min-height:\s*0", b) for b in main):
            fails.append("%s 缺少 min-height: 0（flex 子项默认 auto，内容仍会撑高壳）"
                         % '.content')
        if not any(re.search(r"overflow-y:\s*auto", b) for b in main):
            fails.append("%s 没有 overflow-y: auto（长内容无处可滚，只能撑高文档）"
                         % '.content')

    # 4) main 本身不滚动也不吃满高度：撑满会让内容短时也溢出，提示条下方
    #    凭空多出一段能滚的空白。它按内容取高，滚动交给上一层的 .content。
    content = re.findall(r"(?<![-\w.])main\s*\{([^}]*)\}", css)
    if not content:
        fails.append("找不到 %s 规则" % 'main')
    else:
        body = " ".join(content)
        if re.search(r"overflow-y:\s*auto", body):
            fails.append("main 自己滚动了 —— 滚动应当只发生在 .content 那一层")
        if not re.search(r"flex:\s*0\s+0\s+auto", body):
            fails.append("main 少了 flex: 0 0 auto（撑满高度会让内容短时也溢出）")

    return fails


if __name__ == "__main__":
    sys.exit(main())

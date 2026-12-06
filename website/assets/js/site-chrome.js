/**
 * 官网公共外壳（导航 + 页脚）
 *
 * 首页、帮助中心与三个文档频道页共用同一份导航与页脚，
 * 保证整站体验一致：改一处即可同步所有页面。
 *
 * 一级导航含「文档」下拉（hover / 点按展开三个规范文档），
 * 文档页内部的二级标签栏（docs-tabs）由 buildDocTabs 单独渲染。
 *
 * 用法：页面里放 <div id="site-nav"></div> / <div id="site-footer"></div>，
 * 再在 main.js 之前引入本文件。
 */
(function () {
    var HOME = 'index.html';
    var HELP = 'help.html';

    // 文档频道（二级标签栏）：顶部导航只保留一个入口，频道内横向扩展
    var DOC_TABS = [
        { label: '帮助中心', page: HELP },
        { label: '演示语法', page: 'slideshow-syntax.html' },
        { label: '主题规范', page: 'theme-spec.html' },
        { label: '技能规范', page: 'skill-spec.html' }
    ];

    // 顶部「文档」下拉的子菜单 = 三个规范文档（帮助中心保持独立一级项）
    var DOC_CHANNELS = DOC_TABS.filter(function (t) { return t.page !== HELP; });

    // 首页锚点区块；文档页上会自动补 index.html 前缀
    var LINKS = [
        { label: '首页', page: HOME },
        { label: '功能', hash: 'features' },
        { label: '七种模式', hash: 'modes' },
        { label: '演示模式', hash: 'slideshow' },
        { label: 'AI 助手', hash: 'ai' },
        { label: '主题', hash: 'themes' },
        { label: '快捷键', hash: 'shortcuts' },
        { label: '更新', hash: 'changelog' },
        { label: '常见问题', hash: 'faq' },
        { label: '下载', hash: 'download' },
        { label: '文档', docs: true },
        { label: '帮助中心', page: HELP }
    ];

    var currentPage = location.pathname.split('/').pop().toLowerCase() || HOME;
    if (/\/help\/?$/.test(location.pathname)) currentPage = HELP;
    var isDocsPage = DOC_TABS.some(function (t) { return t.page === currentPage; }) ||
        /\/help\/?$/.test(location.pathname);

    // 跨页锚点不要走全局 smooth：从首页点到帮助中心时，浏览器会从页首一路动画到目标，
    // 看起来像「没定位准」。进页面时瞬时到位，加载完再恢复平滑（页内点目录仍然平滑）。
    if (isDocsPage && location.hash) {
        var rootEl = document.documentElement;
        rootEl.style.scrollBehavior = 'auto';
        window.addEventListener('load', function () {
            setTimeout(function () { rootEl.style.scrollBehavior = ''; }, 400);
        });
    }

    function resolve(link) {
        if (link.page) return link.page;
        return isDocsPage ? HOME + '#' + link.hash : '#' + link.hash;
    }

    // 「文档」一级导航：hover（或点按）展开三个规范文档子菜单
    function buildDocsDropdown() {
        var docsActive = DOC_CHANNELS.some(function (d) { return d.page === currentPage; });
        var submenu = DOC_CHANNELS.map(function (d) {
            var subActive = d.page === currentPage;
            return '<a href="' + d.page + '"' +
                (subActive ? ' class="active" aria-current="page"' : '') +
                '>' + d.label + '</a>';
        }).join('');
        return '' +
            '<div class="nav-drop">' +
                '<button type="button" class="nav-drop-trigger' + (docsActive ? ' active' : '') + '"' +
                    ' aria-haspopup="true" aria-expanded="false">文档' +
                    '<svg class="nav-drop-caret" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3.5 5 6.5 8 3.5"/></svg>' +
                '</button>' +
                '<div class="nav-drop-menu">' + submenu + '</div>' +
            '</div>';
    }

    function buildNav() {
        var items = LINKS.map(function (link) {
            if (link.docs) return buildDocsDropdown();
            var url = resolve(link);
            // 帮助中心只在 help.html 上高亮；三个规范文档页由「文档」下拉高亮
            var active = link.page === HELP && currentPage === HELP;
            return '<a href="' + url + '"' +
                (active ? ' class="active" aria-current="page"' : '') +
                '>' + link.label + '</a>';
        }).join('');

        var download = '<a href="https://github.com/laoduu/YiziMarkdown" target="_blank" class="btn-nav">' +
            '<svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>' +
            'GitHub</a>';

        return '' +
            '<nav class="nav" id="nav">' +
                '<div class="nav-inner">' +
                    '<a href="' + HOME + '" class="nav-brand">' +
                        '<img src="assets/icon.png" alt="YiziMarkdown">' +
                        '<span><span class="yizi">Yizi</span><span class="markdown">Markdown</span></span>' +
                    '</a>' +
                    '<button class="nav-toggle" id="navToggle" aria-label="展开导航菜单" aria-expanded="false">' +
                        '<span></span><span></span><span></span>' +
                    '</button>' +
                    '<div class="nav-links" id="navLinks">' + items + download + '</div>' +
                '</div>' +
            '</nav>';
    }

    function buildDocTabs() {
        var items = DOC_TABS.map(function (tab) {
            var active = tab.page === currentPage;
            return '<a href="' + tab.page + '"' +
                (active ? ' class="active" aria-current="page"' : '') +
                '>' + tab.label + '</a>';
        }).join('');
        return '' +
            '<nav class="docs-tabs" aria-label="文档导航">' +
                '<div class="docs-tabs-inner">' + items + '</div>' +
            '</nav>';
    }

    function buildFooter() {
        return '' +
            '<footer class="footer">' +
                '<p>&copy; 2026 YiziMarkdown &middot; ' +
                    '<a href="https://github.com/laoduu/YiziMarkdown/blob/main/LICENSE" target="_blank">MIT License</a> &middot; ' +
                    '<a href="' + HELP + '">帮助中心</a> &middot; ' +
                    '<a href="slideshow-syntax.html">演示语法</a> &middot; ' +
                    '<a href="theme-spec.html">主题规范</a> &middot; ' +
                    '<a href="skill-spec.html">技能规范</a> &middot; ' +
                    'Built with Tauri + React + CodeMirror 6' +
                '</p>' +
                '<p style="margin-top: 6px; font-size: 12px; color: #94a3b8;">渝ICP备2023007919号-1</p>' +
            '</footer>';
    }

    var navSlot = document.getElementById('site-nav');
    var tabsSlot = document.getElementById('docs-tabs');
    var footerSlot = document.getElementById('site-footer');
    if (navSlot) navSlot.outerHTML = buildNav();
    if (tabsSlot) tabsSlot.outerHTML = buildDocTabs();
    if (footerSlot) footerSlot.outerHTML = buildFooter();

    // 导航滚动态
    var nav = document.getElementById('nav');
    if (nav) {
        window.addEventListener('scroll', function () {
            nav.classList.toggle('scrolled', window.scrollY > 10);
        });
    }

    // 移动端菜单（≤900px 折叠）
    var toggle = document.getElementById('navToggle');
    var links = document.getElementById('navLinks');
    if (toggle && links) {
        toggle.addEventListener('click', function () {
            var open = links.classList.toggle('open');
            toggle.classList.toggle('open', open);
            toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
        links.addEventListener('click', function (e) {
            if (e.target.closest('a')) {
                links.classList.remove('open');
                toggle.classList.remove('open');
                toggle.setAttribute('aria-expanded', 'false');
            }
        });
    }

    // 「文档」下拉：桌面 hover 展开（纯 CSS）；这里补点按与 Esc 关闭（触屏没有 hover）
    var drop = document.querySelector('.nav-drop');
    if (drop) {
        var dropTrigger = drop.querySelector('.nav-drop-trigger');
        dropTrigger.addEventListener('click', function () {
            var open = drop.classList.toggle('open');
            dropTrigger.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
        document.addEventListener('click', function (e) {
            if (!drop.contains(e.target)) {
                drop.classList.remove('open');
                dropTrigger.setAttribute('aria-expanded', 'false');
            }
        });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') {
                drop.classList.remove('open');
                dropTrigger.setAttribute('aria-expanded', 'false');
            }
        });
    }
})();

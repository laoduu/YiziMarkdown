/**
 * HTML 导出屏幕版脚本：目录抽屉、页面搜索、字号、明暗、回到顶部。
 *
 * 以字符串形式内联进导出的单文件 HTML；不依赖任何外部库，也不发起网络请求。
 */
export const EXPORT_SCREEN_SCRIPT = `
(function () {
  var doc = document;
  var root = doc.documentElement;
  var content = doc.querySelector('.editor-content');
  if (!content) return;

  // 有左侧目录时，阅读工具栏 / 搜索框以右侧正文列为基准居中，而不是整个视口。
  var main = doc.querySelector('.export-main');
  function syncExportLayout() {
    if (!main) return;
    var rect = main.getBoundingClientRect();
    if (!rect.width) return;
    root.style.setProperty('--export-main-center', Math.round(rect.left + rect.width / 2) + 'px');
    root.style.setProperty('--export-main-width', Math.round(rect.width) + 'px');
  }
  if (main) {
    syncExportLayout();
    window.addEventListener('resize', syncExportLayout);
    window.addEventListener('load', syncExportLayout);
    if (window.ResizeObserver) {
      try { new ResizeObserver(syncExportLayout).observe(main); } catch (e) {}
    }
  }

  function isExternalHref(href) {
    return /^(https?:)?\\/\\//i.test(href || '');
  }

  // 老版 X5 / WebView 没有 Element.closest，用 matches + 向上遍历兜底。
  function closestEl(el, selector) {
    while (el && el !== doc) {
      if (el.nodeType === 1) {
        var matches = el.matches || el.webkitMatchesSelector || el.msMatchesSelector;
        if (matches && matches.call(el, selector)) return el;
      }
      el = el.parentNode;
    }
    return null;
  }

  var raf = window.requestAnimationFrame || window.webkitRequestAnimationFrame || function (cb) {
    return setTimeout(cb, 16);
  };

  // 外部链接强制新窗口打开：连页面内原生写死的 target="_self" 也一并覆盖。
  var externalLinks = doc.querySelectorAll('a[href]');
  for (var li = 0; li < externalLinks.length; li++) {
    var linkHref = externalLinks[li].getAttribute('href') || '';
    if (!isExternalHref(linkHref)) continue;
    externalLinks[li].setAttribute('target', '_blank');
    externalLinks[li].setAttribute('rel', 'noopener noreferrer');
  }

  var lang = (root.lang || 'en').toLowerCase();
  var zh = lang.indexOf('zh') === 0;
  var L = zh
    ? { none: '无结果', more: '500+' }
    : { none: 'No results', more: '500+' };
  var reduceMotion = false;
  try { reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) {}

  var search = doc.getElementById('export-search');
  var input = doc.getElementById('export-search-input');
  var count = search ? search.querySelector('.export-search-count') : null;
  var marks = [];
  var active = -1;
  var searchTimer = 0;

  function scrollBehavior() {
    return reduceMotion ? 'auto' : 'smooth';
  }

  function clearMarks() {
    for (var i = 0; i < marks.length; i++) {
      var mark = marks[i];
      var parent = mark.parentNode;
      if (parent) {
        parent.replaceChild(doc.createTextNode(mark.textContent || ''), mark);
        if (parent.normalize) parent.normalize();
      }
    }
    marks = [];
    active = -1;
  }

  function textNodes() {
    var out = [];
    var walker = doc.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        var parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        var tag = parent.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    while (walker.nextNode()) out.push(walker.currentNode);
    return out;
  }

  function setActive(index) {
    if (!marks.length) {
      if (count) count.textContent = L.none;
      return;
    }
    if (active >= 0 && marks[active]) marks[active].classList.remove('is-active');
    active = ((index % marks.length) + marks.length) % marks.length;
    var mark = marks[active];
    mark.classList.add('is-active');
    if (count) {
      count.textContent = (active + 1) + ' / ' + marks.length + (marks.length >= 500 ? ' (' + L.more + ')' : '');
    }
    try {
      mark.scrollIntoView({ block: 'center', behavior: scrollBehavior() });
    } catch (e) {
      mark.scrollIntoView();
    }
  }

  function runSearch() {
    if (!input) return;
    var query = input.value.trim();
    clearMarks();
    if (!query) {
      if (count) count.textContent = '';
      return;
    }
    var lower = query.toLocaleLowerCase();
    var nodes = textNodes();
    var limit = 500;
    var total = 0;
    for (var n = 0; n < nodes.length && total < limit; n++) {
      var node = nodes[n];
      var text = node.nodeValue || '';
      var low = text.toLocaleLowerCase();
      if (!low || low.indexOf(lower) < 0) continue;
      var pieces = [];
      var last = 0;
      var from = 0;
      var hit = false;
      while (total < limit) {
        var idx = low.indexOf(lower, from);
        if (idx < 0) break;
        if (idx > last) pieces.push(doc.createTextNode(text.slice(last, idx)));
        var mark = doc.createElement('mark');
        mark.className = 'export-search-hit';
        mark.textContent = text.slice(idx, idx + query.length);
        pieces.push(mark);
        marks.push(mark);
        last = idx + query.length;
        from = last;
        total++;
        hit = true;
      }
      if (hit) {
        if (last < text.length) pieces.push(doc.createTextNode(text.slice(last)));
        var fragment = doc.createDocumentFragment();
        for (var p = 0; p < pieces.length; p++) fragment.appendChild(pieces[p]);
        node.parentNode.replaceChild(fragment, node);
      }
    }
    if (marks.length) setActive(0);
    else if (count) count.textContent = L.none;
  }

  function scheduleSearch() {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 150);
  }

  function nextMatch() {
    if (!marks.length) runSearch();
    else setActive(active + 1);
  }

  function prevMatch() {
    if (!marks.length) runSearch();
    else setActive(active - 1);
  }

  function openSearch() {
    if (!search) return;
    if (toc && toc.classList.contains('open')) closeToc();
    search.hidden = false;
    search.classList.add('open');
    if (input) {
      input.focus();
      input.select();
      if (input.value) runSearch();
    }
  }

  function closeSearch() {
    if (!search) return;
    search.hidden = true;
    search.classList.remove('open');
    clearMarks();
    if (count) count.textContent = '';
  }

  if (search && input) {
    input.addEventListener('input', scheduleSearch);
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (event.shiftKey) prevMatch();
        else nextMatch();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closeSearch();
      }
    });
  }

  var toc = doc.getElementById('export-toc');
  var backdrop = doc.getElementById('export-toc-backdrop');

  function openToc() {
    if (!toc) return;
    if (search && !search.hidden) closeSearch();
    toc.classList.add('open');
    if (backdrop) {
      backdrop.hidden = false;
      backdrop.classList.add('open');
    }
    doc.body.classList.add('export-toc-open');
  }

  function closeToc() {
    if (toc) toc.classList.remove('open');
    if (backdrop) {
      backdrop.classList.remove('open');
      backdrop.hidden = true;
    }
    doc.body.classList.remove('export-toc-open');
  }

  if (backdrop) backdrop.addEventListener('click', closeToc);
  if (toc) {
    toc.addEventListener('click', function (event) {
      var target = event.target;
      if (closestEl(target, 'a')) closeToc();
    });
  }

  // 目录随正文滚动同步：当前章节高亮，并让对应条目保持在目录可视区内。
  var tocBody = toc ? (toc.querySelector('.export-toc-body') || toc) : null;
  var tocLinks = toc ? Array.prototype.slice.call(toc.querySelectorAll('a')) : [];
  var tocLinkMap = {};
  for (var ti = 0; ti < tocLinks.length; ti++) {
    var href = tocLinks[ti].getAttribute('href') || '';
    if (href.charAt(0) === '#') tocLinkMap[href.slice(1)] = tocLinks[ti];
  }
  var tocHeadings = content
    ? Array.prototype.slice.call(content.querySelectorAll('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]'))
    : [];
  var tocActiveId = '';
  var tocTick = false;

  function syncToc() {
    if (!tocBody || !tocLinks.length || !tocHeadings.length) return;
    var activeId = '';
    for (var i = 0; i < tocHeadings.length; i++) {
      var top = tocHeadings[i].getBoundingClientRect().top;
      if (top <= 96) {
        if (tocLinkMap[tocHeadings[i].id]) activeId = tocHeadings[i].id;
      } else {
        break;
      }
    }
    if (!activeId && tocHeadings.length && tocLinkMap[tocHeadings[0].id]) {
      activeId = tocHeadings[0].id;
    }
    if (!activeId || activeId === tocActiveId) return;
    tocActiveId = activeId;
    for (var j = 0; j < tocLinks.length; j++) {
      if (tocLinks[j].getAttribute('href') === '#' + activeId) tocLinks[j].classList.add('is-active');
      else tocLinks[j].classList.remove('is-active');
    }
    var activeLink = tocLinkMap[activeId];
    if (activeLink) {
      var linkRect = activeLink.getBoundingClientRect();
      var bodyRect = tocBody.getBoundingClientRect();
      if (linkRect.top < bodyRect.top + 8 || linkRect.bottom > bodyRect.bottom - 8) {
        tocBody.scrollTop += linkRect.top - bodyRect.top - tocBody.clientHeight / 2 + linkRect.height / 2;
      }
    }
  }

  function onTocScroll() {
    if (tocTick) return;
    tocTick = true;
    raf(function () {
      tocTick = false;
      syncToc();
    });
  }

  if (tocBody && tocLinks.length) {
    window.addEventListener('scroll', onTocScroll, { passive: true });
    // 兼容少数把正文放在滚动容器里的阅读器/WebView：捕获阶段也能收到滚动。
    doc.addEventListener('scroll', onTocScroll, true);
    window.addEventListener('resize', onTocScroll);
    window.addEventListener('load', syncToc);
    syncToc();
  }

  var FONT_KEY = 'yizimarkdown-export-font-size';
  var baseSize = parseFloat(getComputedStyle(content).fontSize) || 20;
  var fontSize = baseSize;
  try {
    var savedSize = parseFloat(localStorage.getItem(FONT_KEY) || '');
    if (isFinite(savedSize) && savedSize > 0) fontSize = savedSize;
  } catch (e) {}

  function applyFontSize() {
    fontSize = Math.max(14, Math.min(30, fontSize));
    content.style.setProperty('--export-font-size', fontSize + 'px');
    content.classList.add('export-font-adjusted');
    try { localStorage.setItem(FONT_KEY, String(fontSize)); } catch (e) {}
  }

  if (fontSize !== baseSize) applyFontSize();

  function changeFont(delta) {
    fontSize = (fontSize || baseSize) + delta;
    applyFontSize();
  }

  var THEME_KEY = 'yizimarkdown-export-dark';
  try {
    var savedTheme = localStorage.getItem(THEME_KEY);
    if (savedTheme === '1') {
      root.classList.add('dark');
      doc.body.classList.add('dark');
    } else if (savedTheme === '0') {
      root.classList.remove('dark');
      doc.body.classList.remove('dark');
    }
  } catch (e) {}

  function toggleTheme() {
    var dark = !root.classList.contains('dark');
    if (dark) {
      root.classList.add('dark');
      doc.body.classList.add('dark');
    } else {
      root.classList.remove('dark');
      doc.body.classList.remove('dark');
    }
    try { localStorage.setItem(THEME_KEY, dark ? '1' : '0'); } catch (e) {}
  }

  function scrollTop() {
    try {
      window.scrollTo({ top: 0, behavior: scrollBehavior() });
    } catch (e) {
      window.scrollTo(0, 0);
    }
  }

  doc.addEventListener('click', function (event) {
    var target = event.target;
    var link = closestEl(target, 'a[href]');
    if (link) {
      var href = link.getAttribute('href') || '';
      if (isExternalHref(href)) {
        event.preventDefault();
        window.open(href, '_blank', 'noopener,noreferrer');
        return;
      }
    }
    var button = closestEl(target, '[data-action]');
    if (!button) return;
    var action = button.getAttribute('data-action');
    if (action === 'search') openSearch();
    else if (action === 'search-next') nextMatch();
    else if (action === 'search-prev') prevMatch();
    else if (action === 'search-close') closeSearch();
    else if (action === 'toc') openToc();
    else if (action === 'toc-close') closeToc();
    else if (action === 'font-dec') changeFont(-1);
    else if (action === 'font-inc') changeFont(1);
    else if (action === 'theme') toggleTheme();
    else if (action === 'top') scrollTop();
  });

  doc.addEventListener('keydown', function (event) {
    var mod = event.ctrlKey || event.metaKey;
    if (mod && (event.key === 'f' || event.key === 'F')) {
      event.preventDefault();
      openSearch();
      return;
    }
    if (event.key === 'Escape') {
      if (search && !search.hidden) closeSearch();
      else if (toc && toc.classList.contains('open')) closeToc();
    }
  });
})();
`

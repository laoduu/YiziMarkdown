/**
 * 官网下载区：系统识别 + Linux 架构 / 格式切换
 *
 * - 只用于首屏推荐，不自动下载、不自动跳转
 * - 识别失败、禁用 JS 或移动端时，首屏落到「选择你的平台 / 桌面版本」
 * - 所有真实下载链接始终保留在 HTML 中
 */
(function () {
    'use strict';

    function detectOS() {
        var ua = navigator.userAgent || '';
        var platform = (navigator.userAgentData && navigator.userAgentData.platform) ||
            navigator.platform || '';
        // iPadOS 13+ 可能伪装成 Macintosh
        var isTouchMac = /Macintosh/i.test(ua) && navigator.maxTouchPoints > 1;

        if (/Android/i.test(ua)) return 'android';
        if (/iPhone|iPad|iPod/i.test(ua) || isTouchMac) return 'ios';
        if (/CrOS/i.test(ua) || /Chrome OS/i.test(platform)) return 'chromeos';
        if (/Windows/i.test(ua) || /^Win/i.test(platform)) return 'windows';
        if (/Macintosh|Mac OS X/i.test(ua) || /^Mac/i.test(platform)) return 'macos';
        if (/Linux/i.test(ua) || /Linux/i.test(platform)) return 'linux';
        return 'unknown';
    }

    var section = document.getElementById('download');
    var hero = document.getElementById('heroDownload');
    if (!section || !hero) return;

    var heroLabel = document.getElementById('heroDownloadLabel');

    function url(name) {
        return section.getAttribute('data-' + name) || '';
    }

    function setHero(os) {
        var map = {
            windows: { href: url('win-installer'), text: '下载 Windows 安装版', card: 'windows' },
            macos: { href: url('macos'), text: '下载 macOS 版', card: 'macos' },
            linux: { href: url('linux-x64-deb'), text: '下载 Linux x64 deb', card: 'linux' },
            android: { href: '#download', text: '选择桌面版本', card: '' },
            ios: { href: '#download', text: '选择桌面版本', card: '' },
            chromeos: { href: '#download', text: '选择你的平台', card: '' },
            unknown: { href: '#download', text: '选择你的平台', card: '' }
        };
        var info = map[os] || map.unknown;

        if (info.href) {
            hero.setAttribute('href', info.href);
            if (/^https?:/i.test(info.href)) {
                hero.setAttribute('target', '_blank');
                hero.setAttribute('rel', 'noopener');
            } else {
                hero.removeAttribute('target');
                hero.removeAttribute('rel');
            }
        }
        if (heroLabel) heroLabel.textContent = info.text;

        var cards = section.querySelectorAll('.download-card');
        for (var i = 0; i < cards.length; i++) {
            cards[i].classList.toggle(
                'is-detected',
                !!info.card && cards[i].getAttribute('data-os') === info.card
            );
        }
    }

    function initLinux() {
        var link = document.getElementById('linuxDownload');
        var label = document.getElementById('linuxDownloadLabel');
        var note = document.getElementById('linuxNote');
        var archGroup = document.getElementById('linuxArch');
        var formatGroup = document.getElementById('linuxFormat');
        if (!link || !label || !note || !archGroup || !formatGroup) return;

        var state = { arch: 'x64', format: 'deb' };
        var archButtons = archGroup.querySelectorAll('button[data-arch]');
        var formatButtons = formatGroup.querySelectorAll('button[data-format]');

        function render() {
            if (state.arch === 'arm64' && state.format === 'appimage') {
                state.format = 'deb';
            }

            var i;
            for (i = 0; i < archButtons.length; i++) {
                var archBtn = archButtons[i];
                var arch = archBtn.getAttribute('data-arch');
                var archActive = arch === state.arch;
                archBtn.classList.toggle('active', archActive);
                archBtn.setAttribute('aria-pressed', archActive ? 'true' : 'false');
            }

            for (i = 0; i < formatButtons.length; i++) {
                var formatBtn = formatButtons[i];
                var format = formatBtn.getAttribute('data-format');
                var disabled = state.arch === 'arm64' && format === 'appimage';
                formatBtn.disabled = disabled;
                if (disabled) formatBtn.setAttribute('title', 'ARM64 AppImage 暂不提供');
                else formatBtn.removeAttribute('title');
                var formatActive = format === state.format;
                formatBtn.classList.toggle('active', formatActive);
                formatBtn.setAttribute('aria-pressed', formatActive ? 'true' : 'false');
            }

            var href = url('linux-' + state.arch + '-' + state.format);
            if (href) link.setAttribute('href', href);

            var archPrefix = state.arch === 'arm64' ? 'ARM64 ' : '';
            var formatText = state.format === 'deb' ? '.deb' :
                state.format === 'appimage' ? 'AppImage' : 'tar.gz';
            label.textContent = '下载 ' + archPrefix + formatText;

            if (state.arch === 'arm64') {
                note.innerHTML = 'ARM64 首次提供，尚未经过足量实机测试；遇到问题欢迎到 ' +
                    '<a href="https://github.com/laoduu/YiziMarkdown/issues" target="_blank" rel="noopener">GitHub Issues</a> 反馈。';
            } else if (state.format === 'appimage') {
                note.textContent = '免安装单文件，下载后 chmod +x 直接运行。';
            } else if (state.format === 'tar') {
                note.textContent = '解压即用，不写入系统目录；需系统已安装 WebKitGTK。';
            } else {
                note.textContent = '推荐 Ubuntu 22.04+ / Debian 12+，安装后自动注册菜单与文件关联。';
            }
        }

        archGroup.addEventListener('click', function (e) {
            var btn = e.target.closest('button[data-arch]');
            if (!btn) return;
            state.arch = btn.getAttribute('data-arch');
            render();
        });

        formatGroup.addEventListener('click', function (e) {
            var btn = e.target.closest('button[data-format]');
            if (!btn || btn.disabled) return;
            state.format = btn.getAttribute('data-format');
            render();
        });

        render();
    }

    setHero(detectOS());
    initLinux();
})();

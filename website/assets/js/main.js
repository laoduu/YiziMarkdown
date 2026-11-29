// Nav scroll 已移至 site-chrome.js（导航为全站共用组件）

    // ===== Theme Stack =====
    const themes = [
        { id: 'liquidglass-prism', name: '液态玻璃 Prism', tag: '玻璃', color: '#2563eb',
          desc: '冰蓝玻璃质感，光影流转，折射光带与多重内阴影，清爽通透（默认主题）',
          img: 'screenshots/liquidglass.webp' },
        { id: 'academic', name: '学术蓝', tag: '经典', color: '#002FA7',
          desc: '深蓝主调，沉稳专业，适配学术论文、技术文档等正式场景',
          img: 'screenshots/academic-blue.webp' },
        { id: 'vibrant', name: '活力橙', tag: '活力', color: '#C2410C',
          desc: '暖橙点缀配奶油纸面，适合营销文案、产品宣传等创意场景',
          img: 'screenshots/vibrant-orange.webp' },
        { id: 'minimal', name: '极简风', tag: '纯净', color: '#27272A',
          desc: '纯黑白灰，零彩色干扰，只靠排版层级，回归写作本身',
          img: 'screenshots/minimal.webp' },
        { id: 'magazine', name: '杂志感', tag: '优雅', color: '#7A1E2B',
          desc: '白纸配衬线标题与酒红墨色，编辑部排版气质，适合文学创作',
          img: 'screenshots/magazine.webp' },
        { id: 'brocade', name: '织锦黄', tag: '锦缎', color: '#A16207',
          desc: '米白纸底、琥珀金线与锦缎纹样，东方织物的温润质感',
          img: 'screenshots/brocade.webp' },
        { id: 'cyberpunk', name: '赛博朋克', tag: '未来', color: '#0077b6',
          desc: '冷白底霓虹青粉，干净利落的未来感，暗色霓虹发光',
          img: 'screenshots/cyberpunk.webp' },
        { id: 'nature', name: '自然风', tag: '清新', color: '#166534',
          desc: '深林绿意配浅绿纸面，沉静专注，适合生活记录、旅行笔记',
          img: 'screenshots/nature.webp' },
        { id: 'lychee', name: '荔枝红', tag: '热情', color: '#C8102E',
          desc: '鲜亮荔枝红，热烈有生命力，适合生活随笔、情感日记',
          img: 'screenshots/lychee.webp' },
        { id: 'violet', name: '紫罗兰', tag: '雅致', color: '#7209B7',
          desc: '雅致紫色调，小众高级，适合诗歌、散文等文艺创作',
          img: 'screenshots/violet.webp' },
        { id: 'mint', name: '薄荷冰沙', tag: '清凉', color: '#0E7884',
          desc: '冷薄荷青绿，清凉通透，长时间写作不视觉疲劳',
          img: 'screenshots/mint.webp' },
        { id: 'typewriter', name: '复古打字机', tag: '复古', color: '#8B6914',
          desc: '米黄稿纸、金棕墨带与等宽字，旧稿打字机质感',
          img: 'screenshots/typewriter.webp' },
        { id: 'sakura', name: '樱花粉', tag: '轻盈', color: '#D6336C',
          desc: '柔亮樱花粉配白纸，轻盈清甜，适合日记、手账与轻阅读',
          img: 'screenshots/sakura.webp' },
    ];

    const stack = document.getElementById('themeStack');
    const selector = document.getElementById('themeSelector');
    let activeIdx = 0;

    // Build cards & buttons
    themes.forEach((t, i) => {
        // Card
        const card = document.createElement('div');
        card.className = 'theme-card';
        card.dataset.index = i;
        card.innerHTML = `<img src="${t.img}" alt="${t.name}" loading="lazy">`;
        card.onclick = () => setActive(i);
        stack.appendChild(card);

        // Button
        const btn = document.createElement('button');
        btn.className = 'theme-btn' + (i === 0 ? ' active' : '');
        btn.dataset.index = i;
        btn.innerHTML = `<span class="theme-btn-dot" style="background:${t.color}"></span><span class="theme-btn-label">${t.name}</span>`;
        btn.onclick = () => setActive(i);
        selector.appendChild(btn);
    });

    function setActive(idx) {
        if (idx === activeIdx) return;
        activeIdx = idx;
        const cards = stack.querySelectorAll('.theme-card');
        const btns = selector.querySelectorAll('.theme-btn');

        cards.forEach((c, i) => {
            c.classList.remove('pos-top', 'pos-middle', 'pos-bottom');
            if (i === idx) c.classList.add('pos-top');
            else if (i === (idx + 1) % themes.length) c.classList.add('pos-middle');
            else c.classList.add('pos-bottom');
        });

        btns.forEach((b, i) => b.classList.toggle('active', i === idx));

        // Update info with fade
        const info = document.getElementById('themeName');
        const tag = document.getElementById('themeTag');
        const desc = document.getElementById('themeDesc');
        [info, tag, desc].forEach(el => el.style.opacity = '0');
        setTimeout(() => {
            info.textContent = themes[idx].name;
            info.style.color = themes[idx].color; // 主题名称使用主题色
            tag.textContent = themes[idx].tag;
            tag.style.background = `rgba(${parseInt(themes[idx].color.slice(1,3), 16)}, ${parseInt(themes[idx].color.slice(3,5), 16)}, ${parseInt(themes[idx].color.slice(5,7), 16)}, 0.07)`;
            tag.style.color = themes[idx].color; // 标签也使用主题色
            desc.textContent = themes[idx].desc;
            [info, tag, desc].forEach(el => el.style.opacity = '1');
        }, 200);
    }

    // Initialize positions
    function initStack() {
        const cards = stack.querySelectorAll('.theme-card');
        cards.forEach((c, i) => {
            c.classList.remove('pos-top', 'pos-middle', 'pos-bottom');
            if (i === 0) c.classList.add('pos-top');
            else if (i === 1) c.classList.add('pos-middle');
            else c.classList.add('pos-bottom');
        });
        // 初始设置主题色和标签样式
        document.getElementById('themeName').style.color = themes[0].color;
        const initialTag = document.getElementById('themeTag');
        initialTag.style.background = `rgba(${parseInt(themes[0].color.slice(1,3), 16)}, ${parseInt(themes[0].color.slice(3,5), 16)}, ${parseInt(themes[0].color.slice(5,7), 16)}, 0.07)`;
        initialTag.style.color = themes[0].color;
    }
    initStack();

    // Auto-rotate
    let autoTimer = setInterval(() => setActive((activeIdx + 1) % themes.length), 4000);
    stack.addEventListener('mouseenter', () => clearInterval(autoTimer));
    stack.addEventListener('mouseleave', () => {
        autoTimer = setInterval(() => setActive((activeIdx + 1) % themes.length), 4000);
    });
    selector.addEventListener('mouseenter', () => clearInterval(autoTimer));
    selector.addEventListener('mouseleave', () => {
        autoTimer = setInterval(() => setActive((activeIdx + 1) % themes.length), 4000);
    });

    // ===== Changelog Tabs =====
    const changelogTabs = document.querySelectorAll('.changelog-tab');
    const changelogPanels = document.querySelectorAll('.changelog-panel');
    
    changelogTabs.forEach(tab => {
        tab.addEventListener('click', () => {
            const version = tab.dataset.version;
            // 切换tab状态
            changelogTabs.forEach(t => t.classList.toggle('active', t === tab));
            // 切换panel
            changelogPanels.forEach(panel => {
                panel.classList.toggle('active', panel.dataset.version === version);
            });
        });
    });

    // Scroll-reveal
    const observer = new IntersectionObserver((entries) => {
        entries.forEach(e => {
            if (e.isIntersecting) {
                e.target.style.opacity = '1';
                e.target.style.transform = 'translateY(0)';
            }
        });
    }, { threshold: 0.15 });
    document.querySelectorAll('.feature-card, .shortcut-item, .changelog-panel, .spotlight-text, .spotlight-visual').forEach(el => {
        el.style.opacity = '0';
        el.style.transform = 'translateY(24px)';
        el.style.transition = 'opacity 0.5s ease, transform 0.5s ease';
        observer.observe(el);
    });
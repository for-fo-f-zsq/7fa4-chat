(function () {
  const rootEl = document.getElementById('root');
  const titleEl = document.getElementById('title');
  const timeEl = document.getElementById('time');
  const testBadgeEl = document.getElementById('test-badge');
  const countBadgeEl = document.getElementById('count-badge');
  const bodyEl = document.getElementById('body');
  const errorEl = document.getElementById('error');
  const jumpBtn = document.getElementById('jump-btn');
  const checkBtn = document.getElementById('check-btn');
  const readBtn = document.getElementById('read-btn');

  let currentNotice = null;
  let lastReportedHeight = 0;

  function reportSize() {
    if (!window.siteNotice) return;
    const h = Math.ceil(rootEl.getBoundingClientRect().height || rootEl.offsetHeight || 0);
    if (h > 0 && h !== lastReportedHeight) {
      lastReportedHeight = h;
      window.siteNotice.resize(h);
    }
  }

  function applyTheme(theme) {
    if (!theme || typeof theme !== 'object') return;
    const doc = document.documentElement;
    doc.setAttribute('data-dark', theme.isDark ? '1' : '0');
    const map = {
      '--sn-bg': theme.bg,
      '--sn-border': theme.border,
      '--sn-fg': theme.fg,
      '--sn-fg-muted': theme.fgMuted,
      '--sn-accent': theme.accent,
      '--sn-accent-hover': theme.accentHover,
      '--sn-accent-soft': theme.accentSoft,
      '--sn-accent-line': theme.accentLine,
      '--sn-on-accent': theme.onAccent,
      '--sn-link': theme.link,
      '--sn-sec-bg': theme.secBg,
      '--sn-sec-hover': theme.secHover,
    };
    for (const k of Object.keys(map)) {
      if (map[k]) doc.style.setProperty(k, map[k]);
    }
  }

  function renderBody(segments, fallbackText) {
    bodyEl.textContent = '';
    if (Array.isArray(segments) && segments.length > 0) {
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (!seg) continue;
        if (seg.type === 'link' && seg.url) {
          const a = document.createElement('a');
          a.textContent = String(seg.text || seg.url);
          a.href = '#';
          a.addEventListener('click', function (e) {
            e.preventDefault();
            window.siteNotice && window.siteNotice.openJump(seg.url);
          });
          bodyEl.appendChild(a);
        } else {
          bodyEl.appendChild(document.createTextNode(String(seg.text || '')));
        }
      }
      return;
    }
    if (fallbackText) {
      bodyEl.textContent = String(fallbackText);
    }
  }

  function applyState(payload) {
    const data = payload || {};
    if (data.theme) applyTheme(data.theme);
    const notice = data.notice || null;
    currentNotice = notice;
    if (!notice) return;

    if (titleEl) {
      titleEl.textContent = String(notice.title || '未读通知');
    }
    timeEl.textContent = notice.relTimeText || '';
    timeEl.title = notice.fullTimeText || '';
    testBadgeEl.style.display = notice.isTest ? '' : 'none';

    const total = Number(data.totalPending) || 0;
    if (total > 1) {
      countBadgeEl.textContent = '还有 ' + total + ' 条';
      countBadgeEl.style.display = '';
    } else {
      countBadgeEl.style.display = 'none';
    }

    renderBody(notice.segments, notice.content || notice.body || notice.text || '');
    jumpBtn.style.display = notice.jumpHref ? '' : 'none';

    if (data.error) {
      errorEl.textContent = String(data.error);
      errorEl.classList.add('show');
    } else {
      errorEl.textContent = '';
      errorEl.classList.remove('show');
    }

    const checkedDone = Boolean(notice.checked);
    const checkPending = Boolean(data.checkPending);
    checkBtn.disabled = checkedDone || checkPending;
    checkBtn.textContent = checkPending ? '确认中…' : (checkedDone ? '已确认' : '我知道了');

    const readPending = Boolean(data.readPending);
    readBtn.disabled = readPending;
    readBtn.textContent = readPending ? '处理中…' : '标为已读';

    requestAnimationFrame(reportSize);
  }

  jumpBtn.addEventListener('click', function () {
    if (!currentNotice || !currentNotice.jumpHref || !window.siteNotice) return;
    window.siteNotice.openJump(currentNotice.jumpHref);
  });

  checkBtn.addEventListener('click', function () {
    if (!currentNotice || !window.siteNotice) return;
    window.siteNotice.confirmCheck(currentNotice.id);
  });

  readBtn.addEventListener('click', function () {
    if (!currentNotice || !window.siteNotice) return;
    window.siteNotice.markRead(currentNotice.id);
  });

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(function () { requestAnimationFrame(reportSize); }).observe(rootEl);
  }
  window.addEventListener('load', reportSize);

  if (window.siteNotice) {
    window.siteNotice.onState(applyState);
  }
})();

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, NotebookPen, Save } from 'lucide-react';
import { adminRequest, errorMessage } from '../../utils/adminApi';
import { formatDateTime } from './AdminUI';

const MEMO_MAX = 50_000;
const MEMO_COLLAPSED_KEY = '7fa4-admin-memo-collapsed';

/**
 * 个人备忘录：与反馈/公告数据完全隔离，按 OJ uid 在服务端隔离存储。
 * - 900ms 防抖自动保存
 * - Ctrl/Cmd + S 立即保存
 * - 折叠状态记录在 localStorage
 */
export default function MemoCard({ uid }) {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem(MEMO_COLLAPSED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [text, setText] = useState('');
  const [savedText, setSavedText] = useState('');
  const [updatedAt, setUpdatedAt] = useState(null);
  const [status, setStatus] = useState({ text: '未加载', tone: 'muted' });
  const [saving, setSaving] = useState(false);

  const loadedRef = useRef(false);
  const dirtyRef = useRef(false);
  const timerRef = useRef(0);
  const latestRef = useRef('');
  const savingRef = useRef(false);

  useEffect(() => {
    savingRef.current = saving;
  }, [saving]);

  const load = async () => {
    try {
      const r = await adminRequest('/memo');
      if (r.status === 200 && r.data?.success) {
        const srv = typeof r.data.content === 'string' ? r.data.content : '';
        const ts = r.data.updatedAt || null;
        setSavedText(srv);
        setUpdatedAt(ts);
        if (!dirtyRef.current) {
          latestRef.current = srv;
          setText(srv);
          setStatus({ text: ts ? '已同步' : '已就绪', tone: ts ? 'ok' : 'muted' });
        }
        loadedRef.current = true;
      } else if (r.status !== 401) {
        setStatus({ text: '备忘录加载失败', tone: 'err' });
      }
    } catch {
      if (!loadedRef.current) setStatus({ text: '备忘录加载失败', tone: 'err' });
    }
  };

  useEffect(() => {
    load();
    return () => window.clearTimeout(timerRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  const save = async (manual = false, explicit) => {
    window.clearTimeout(timerRef.current);
    if (savingRef.current) return;
    const content = explicit !== undefined ? explicit : latestRef.current;
    if (content.length > MEMO_MAX) {
      setStatus({ text: `超出 ${MEMO_MAX} 字限制`, tone: 'err' });
      return;
    }
    if (!manual && content === savedText) {
      dirtyRef.current = false;
      setStatus({ text: updatedAt ? '已同步' : '已就绪', tone: updatedAt ? 'ok' : 'muted' });
      return;
    }
    setSaving(true);
    savingRef.current = true;
    setStatus({ text: '保存中…', tone: 'muted' });
    try {
      const r = await adminRequest('/memo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content })
      });
      if (r.status === 200 && r.data?.success) {
        const saved = typeof r.data.content === 'string' ? r.data.content : content;
        const ts = r.data.updatedAt || new Date().toISOString();
        setSavedText(saved);
        setUpdatedAt(ts);
        if (latestRef.current !== saved) {
          dirtyRef.current = true;
          setStatus({ text: '有未保存修改', tone: 'warn' });
          timerRef.current = window.setTimeout(() => save(false), 900);
        } else {
          dirtyRef.current = false;
          setStatus({ text: '已保存', tone: 'ok' });
        }
      } else {
        dirtyRef.current = true;
        setStatus({ text: `保存失败：${errorMessage(r, '请重试')}`, tone: 'err' });
      }
    } catch {
      dirtyRef.current = true;
      setStatus({ text: '保存失败：网络错误', tone: 'err' });
    } finally {
      setSaving(false);
      savingRef.current = false;
    }
  };

  const onChange = (val) => {
    latestRef.current = val;
    setText(val);
    const dirty = val !== savedText;
    dirtyRef.current = dirty;
    window.clearTimeout(timerRef.current);
    if (val.length > MEMO_MAX) {
      setStatus({ text: `超出 ${MEMO_MAX} 字限制`, tone: 'err' });
      return;
    }
    if (dirty) {
      setStatus({ text: '有未保存修改', tone: 'warn' });
      timerRef.current = window.setTimeout(() => save(false), 900);
    } else {
      setStatus({ text: updatedAt ? '已同步' : '已就绪', tone: updatedAt ? 'ok' : 'muted' });
    }
  };

  const toggle = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(MEMO_COLLAPSED_KEY, next ? '1' : '0');
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  const statusColor =
    status.tone === 'ok'
      ? 'text-emerald-400'
      : status.tone === 'warn'
        ? 'text-amber-300'
        : status.tone === 'err'
          ? 'text-rose-400'
          : 'text-[var(--ink-muted)]';

  return (
    <section
      aria-label="个人备忘录"
      className="rounded-2xl border border-[var(--border-strong)] bg-[#0b0e17]/80 p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <NotebookPen className="h-4 w-4 text-cyan-400" width={16} height={16} />
          <h2 className="text-[16px] font-semibold text-[var(--ink-primary)]">个人备忘录</h2>
          <span className="rounded-full border border-cyan-400/30 bg-cyan-400/10 px-2.5 py-0.5 font-mono text-[11px] text-cyan-300">
            仅自己可见 · UID {uid} 独立存储 · 跨设备同步
          </span>
        </div>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!collapsed}
          className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-white/[0.04] px-3 py-1 text-[12px] font-medium text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)] cursor-pointer"
        >
          <span>{collapsed ? '展开' : '收起'}</span>
          <ChevronDown className={`h-3.5 w-3.5 transition-transform ${collapsed ? '-rotate-90' : ''}`} width={14} height={14} />
        </button>
      </div>

      {!collapsed && (
        <div className="mt-3.5 space-y-3">
          <textarea
            aria-label="个人备忘录内容"
            rows={4}
            maxLength={MEMO_MAX}
            value={text}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                save(true, e.currentTarget.value);
              }
            }}
            placeholder="记录待跟进事项、排查思路或版本备忘…（900ms 防抖自动保存，Ctrl+S 手动保存）"
            className="site-textarea-autosize w-full min-h-[112px] resize-y rounded-xl border border-[var(--border-hairline)] bg-[#060911]/85 px-4 py-3 text-[14px] leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-faint)] outline-none transition-colors focus:border-cyan-400/70 focus:ring-2 focus:ring-cyan-400/20"
          />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3 font-mono text-[12.5px] tabular-nums">
              <span className={`font-sans font-medium ${statusColor}`}>{status.text}</span>
              <span className="text-[var(--ink-faint)]">·</span>
              <span className="text-[var(--ink-muted)]">上次保存：{updatedAt ? formatDateTime(updatedAt) : '尚未保存'}</span>
              <span className="text-[var(--ink-faint)]">·</span>
              <span className="text-[var(--ink-muted)]">
                {text.length} / {MEMO_MAX}
              </span>
            </div>
            <button
              type="button"
              disabled={saving}
              onClick={() => save(true)}
              className="inline-flex items-center gap-1.5 rounded-full bg-white px-4 py-1.5 text-[12.5px] font-semibold text-[#050811] transition-all hover:opacity-92 disabled:opacity-60 cursor-pointer"
            >
              <Save className="h-3.5 w-3.5" width={14} height={14} />
              <span>保存备忘录</span>
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

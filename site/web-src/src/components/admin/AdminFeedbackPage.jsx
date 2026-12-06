import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  CheckCircle2,
  Clipboard,
  Inbox,
  MessageSquare,
  RefreshCw,
  Save,
  Search,
  Trash2,
  ZoomIn
} from 'lucide-react';
import LightboxDialog from '../LightboxDialog';
import MemoCard from './MemoCard';
import { copyTextToClipboard, handlePointerSpotlight } from '../../utils/format';
import { sitePath } from '../../utils/siteBase';
import {
  Badge,
  ErrorBanner,
  EmptyState,
  LoadingBlock,
  PageHeader,
  formatDateTime
} from './AdminUI';

const PLATFORM_LABELS = {
  windows: 'Windows',
  linux: 'Linux',
  web: '网页版',
  macos: 'macOS',
  android: 'Android',
  unknown: '未知'
};

async function feedbackApi(subPath, opts = {}) {
  let res;
  try {
    res = await fetch(sitePath(`api/feedback/admin${subPath}`), {
      credentials: 'same-origin',
      ...opts
    });
  } catch {
    return { status: 0, ok: false, data: {}, networkError: true };
  }
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent('admin:auth-error', { detail: { status: 401, data } }));
  } else if (res.status === 503) {
    window.dispatchEvent(new CustomEvent('admin:oj-down', { detail: { status: 503, data } }));
  }
  return { status: res.status, ok: res.ok, data };
}

function initErrorMessage(r, fallback) {
  if (r.networkError) return '网络错误，请稍后重试';
  const err = r.data?.error;
  if (err && typeof err === 'object' && err.message) return err.message;
  if (typeof err === 'string') return err;
  return fallback;
}

export default function AdminFeedbackPage({ user, notify }) {
  const [items, setItems] = useState([]);
  const [loadingList, setLoadingList] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [tab, setTab] = useState('all');
  const [platformFilter, setPlatformFilter] = useState('all');
  const [query, setQuery] = useState('');

  const [confirmDeleteId, setConfirmDeleteId] = useState('');
  const [deletingId, setDeletingId] = useState('');
  const [togglingId, setTogglingId] = useState('');
  const [copiedId, setCopiedId] = useState('');

  const [lightboxImages, setLightboxImages] = useState([]);
  const [lightboxIdx, setLightboxIdx] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const loadList = async () => {
    setLoadingList(true);
    setLoadError('');
    try {
      const r = await feedbackApi('/list');
      if (r.status === 200) {
        setItems(Array.isArray(r.data?.items) ? r.data.items : []);
        setConfirmDeleteId('');
      } else if (r.status !== 401 && r.status !== 503) {
        setLoadError(initErrorMessage(r, '反馈列表加载失败'));
      }
    } catch {
      setLoadError('反馈列表加载失败，请稍后重试');
    } finally {
      setLoadingList(false);
    }
  };

  useEffect(() => {
    loadList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleToggleStatus = async (item) => {
    const nextStatus = item.status === 'handled' ? 'new' : 'handled';
    setTogglingId(item.id);
    try {
      const r = await feedbackApi('/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: item.id, status: nextStatus })
      });
      if (r.status === 200) {
        setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, status: nextStatus } : it)));
        notify?.(`反馈 ${item.id} 已标记为${nextStatus === 'handled' ? '已处理' : '待处理'}`, 'ok');
      } else if (r.status !== 401 && r.status !== 503) {
        notify?.(initErrorMessage(r, '状态更新失败'), 'err');
      }
    } catch {
      notify?.('状态更新失败：网络错误', 'err');
    } finally {
      setTogglingId('');
    }
  };

  const handleConfirmDelete = async (targetId) => {
    setDeletingId(targetId);
    try {
      const r = await feedbackApi('/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: targetId })
      });
      if (r.status === 200 || r.status === 404) {
        setItems((prev) => prev.filter((it) => it.id !== targetId));
        setConfirmDeleteId('');
        notify?.(`反馈 ${targetId} 已删除`, 'ok');
        if (r.status === 200 && typeof r.data?.total === 'number' && r.data.total !== items.length - 1) {
          loadList();
        }
      } else if (r.status !== 401 && r.status !== 503) {
        notify?.(initErrorMessage(r, '删除失败'), 'err');
      }
    } catch {
      notify?.('删除失败：网络错误', 'err');
    } finally {
      setDeletingId('');
    }
  };

  const handleCopyId = async (id) => {
    if (await copyTextToClipboard(id)) {
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((curr) => (curr === id ? '' : curr)), 1600);
    }
  };

  const newCount = useMemo(() => items.filter((it) => it.status !== 'handled').length, [items]);
  const handledCount = items.length - newCount;

  const availablePlatforms = useMemo(() => {
    const counts = new Map();
    for (const it of items) {
      const p = it.platform || 'unknown';
      counts.set(p, (counts.get(p) || 0) + 1);
    }
    return Array.from(counts.entries());
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((it) => {
      if (tab === 'new' && it.status === 'handled') return false;
      if (tab === 'handled' && it.status !== 'handled') return false;
      if (platformFilter !== 'all' && (it.platform || 'unknown') !== platformFilter) return false;
      if (!q) return true;
      const haystack = `${it.content || ''} ${it.contact || ''} ${it.id || ''} ${it.version || ''} ${it.page || ''}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [items, tab, platformFilter, query]);

  const filtersActive = tab !== 'all' || platformFilter !== 'all' || query.trim();
  const clearFilters = () => {
    setTab('all');
    setPlatformFilter('all');
    setQuery('');
  };

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Feedback"
        title="反馈管理"
        description={`共 ${items.length} 条用户反馈 · 待处理 ${newCount} 条 · 已处理 ${handledCount} 条。可筛选、搜索、标记状态、删除并预览截图附件。`}
        actions={
          <button
            type="button"
            onClick={loadList}
            disabled={loadingList}
            className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-white/[0.04] px-3.5 py-2 text-[13px] font-medium text-[var(--ink-primary)] transition-colors hover:bg-white/10 disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingList ? 'animate-spin text-cyan-400' : ''}`} width={14} height={14} />
            <span>刷新列表</span>
          </button>
        }
      />

      <MemoCard uid={user?.uid} />

      {loadError && <ErrorBanner message={loadError} onRetry={loadList} />}

      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-2.5">
          <div
            role="tablist"
            aria-label="状态筛选"
            className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-white/[0.03] p-1"
          >
            {[
              { id: 'all', label: '全部', count: items.length },
              { id: 'new', label: '待处理', count: newCount },
              { id: 'handled', label: '已处理', count: handledCount }
            ].map((t) => {
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTab(t.id)}
                  className={[
                    'inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[13px] transition-all cursor-pointer',
                    active
                      ? 'border border-indigo-400/40 bg-indigo-500/22 font-semibold text-[var(--ink-primary)] shadow-sm'
                      : 'border border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                  ].join(' ')}
                >
                  <span>{t.label}</span>
                  <span className="font-mono text-[11px] tabular-nums opacity-80">{t.count}</span>
                </button>
              );
            })}
          </div>

          {availablePlatforms.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPlatformFilter('all')}
                className={[
                  'rounded-full border px-2.5 py-1 text-[12px] transition-colors cursor-pointer',
                  platformFilter === 'all'
                    ? 'border-cyan-400/40 bg-cyan-400/12 font-medium text-cyan-200'
                    : 'border-[var(--border-hairline)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                ].join(' ')}
              >
                全平台
              </button>
              {availablePlatforms.map(([pf, count]) => (
                <button
                  key={pf}
                  type="button"
                  onClick={() => setPlatformFilter((curr) => (curr === pf ? 'all' : pf))}
                  className={[
                    'rounded-full border px-2.5 py-1 text-[12px] transition-colors cursor-pointer',
                    platformFilter === pf
                      ? 'border-cyan-400/40 bg-cyan-400/12 font-medium text-cyan-200'
                      : 'border-[var(--border-hairline)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                  ].join(' ')}
                >
                  {PLATFORM_LABELS[pf] || pf} {count}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="relative w-full lg:w-[300px]">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-faint)]" width={16} height={16} />
          <input
            type="search"
            aria-label="搜索反馈内容、联系方式或编号"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="搜索内容 / 联系方式 / 编号…"
            className="w-full rounded-full border border-[var(--border-strong)] bg-[#060911]/85 py-2 pl-9 pr-4 text-[13.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-faint)] outline-none transition-colors focus:border-indigo-400/80 focus:ring-2 focus:ring-indigo-500/20"
          />
        </div>
      </div>

      {loadingList && items.length === 0 ? (
        <LoadingBlock label="正在读取反馈列表…" />
      ) : filteredItems.length === 0 ? (
        <EmptyState
          icon={Inbox}
          title={items.length === 0 ? '还没有收到任何反馈' : '没有符合当前条件的反馈条目'}
          description={items.length === 0 ? '用户提交的反馈会显示在这里。' : '试试调整筛选条件或清空搜索关键字。'}
          action={
            filtersActive && items.length > 0 ? (
              <button
                type="button"
                onClick={clearFilters}
                className="inline-flex items-center rounded-full border border-[var(--border-strong)] bg-white/[0.04] px-4 py-1.5 text-[12.5px] text-[var(--ink-primary)] transition-colors hover:bg-white/10 cursor-pointer"
              >
                清空筛选条件
              </button>
            ) : null
          }
        />
      ) : (
        <div className="space-y-4">
          <AnimatePresence initial={false}>
            {filteredItems.map((it) => {
              const isHandled = it.status === 'handled';
              const isConfirming = confirmDeleteId === it.id;
              const isDeleting = deletingId === it.id;
              const isToggling = togglingId === it.id;
              const attachments = Array.isArray(it.attachments) ? it.attachments : [];

              return (
                <motion.article
                  key={it.id}
                  layout
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: isHandled ? 0.8 : 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.98 }}
                  onPointerMove={handlePointerSpotlight}
                  className={[
                    'spotlight-card rounded-2xl border border-[var(--border-hairline)] border-l-[3px] p-5 transition-opacity hover:opacity-100 sm:p-6',
                    isHandled ? 'border-l-emerald-400/70' : 'border-l-indigo-400'
                  ].join(' ')}
                >
                  <div className="mb-3 flex flex-wrap items-center gap-2">
                    <Badge tone="indigo">{PLATFORM_LABELS[it.platform] || it.platform || '未知'}</Badge>
                    <Badge tone={isHandled ? 'emerald' : 'rose'}>{isHandled ? '已处理' : '待处理'}</Badge>
                    <time dateTime={it.createdAt} className="font-mono text-[12px] tabular-nums text-[var(--ink-muted)] sm:ml-auto">
                      {formatDateTime(it.createdAt)}
                    </time>
                  </div>

                  <p className="mb-4 whitespace-pre-wrap break-words text-[14.5px] leading-[1.72] text-[var(--ink-primary)]">{it.content}</p>

                  {(it.version || it.contact || it.page || it.ip) && (
                    <div className="mb-4 flex flex-wrap gap-x-5 gap-y-1.5 rounded-xl border border-[var(--border-hairline)] bg-[#060911]/60 px-3.5 py-2.5 text-[12px] text-[var(--ink-muted)]">
                      {it.version && (
                        <span>
                          版本 <code className="font-mono text-[var(--ink-secondary)]">{it.version}</code>
                        </span>
                      )}
                      {it.contact && (
                        <span className="break-all">
                          联系 <span className="text-[var(--ink-secondary)]">{it.contact}</span>
                        </span>
                      )}
                      {it.page && (
                        <span className="break-all">
                          来源 <span className="font-mono text-[var(--ink-secondary)]">{it.page}</span>
                        </span>
                      )}
                      {it.ip && (
                        <span>
                          IP <code className="font-mono text-[var(--ink-secondary)]">{it.ip}</code>
                        </span>
                      )}
                    </div>
                  )}

                  {attachments.length > 0 && (
                    <div className="mb-4 flex flex-wrap gap-2.5">
                      {attachments.map((att, attIdx) => (
                        <div key={att.file} className="group relative">
                          <button
                            type="button"
                            onClick={() => {
                              setLightboxImages(
                                attachments.map((a, idx) => ({
                                  src: sitePath(a.url),
                                  alt: a.name || `反馈 ${it.id} 截图 ${idx + 1}`,
                                  label: a.name || a.file
                                }))
                              );
                              setLightboxIdx(attIdx);
                              setLightboxOpen(true);
                            }}
                            aria-label={`预览截图 ${att.name || att.file}`}
                            className="relative block h-24 w-24 cursor-zoom-in overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[#0b0e17] focus-visible:outline-2 focus-visible:outline-cyan-400"
                          >
                            <img
                              src={sitePath(att.url)}
                              alt={att.name || '截图附件'}
                              loading="lazy"
                              className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                            />
                            <span className="absolute inset-0 grid place-items-center bg-black/0 transition-colors group-hover:bg-black/30">
                              <ZoomIn className="h-5 w-5 text-white opacity-0 transition-opacity group-hover:opacity-100" width={20} height={20} />
                            </span>
                          </button>
                          <a
                            href={sitePath(att.url)}
                            download={att.name || att.file}
                            className="mt-1 flex items-center justify-center gap-1 rounded-md text-[11px] font-medium text-[var(--ink-muted)] transition-colors hover:text-cyan-300"
                          >
                            <Save className="h-3 w-3" width={12} height={12} />
                            下载
                          </a>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={isDeleting || isToggling}
                        onClick={() => handleToggleStatus(it)}
                        className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-white/[0.04] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--ink-primary)] transition-colors hover:bg-white/10 disabled:opacity-50 cursor-pointer"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" width={14} height={14} />
                        <span>{isHandled ? '标记待处理' : '标记已处理'}</span>
                      </button>

                      {!isConfirming ? (
                        <button
                          type="button"
                          data-delete={it.id}
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteId(it.id)}
                          className="inline-flex items-center gap-1.5 rounded-full border border-rose-400/35 bg-rose-500/12 px-3.5 py-1.5 text-[12.5px] font-medium text-rose-300 transition-colors hover:bg-rose-500/22 disabled:opacity-50 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" width={14} height={14} />
                          <span>删除</span>
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            data-confirm-delete={it.id}
                            disabled={isDeleting}
                            onClick={() => handleConfirmDelete(it.id)}
                            className="inline-flex items-center gap-1.5 rounded-full bg-rose-500 px-3.5 py-1.5 text-[12.5px] font-semibold text-white transition-all hover:brightness-110 disabled:opacity-60 cursor-pointer"
                          >
                            {isDeleting ? '删除中…' : '确认删除'}
                          </button>
                          <button
                            type="button"
                            disabled={isDeleting}
                            onClick={() => setConfirmDeleteId('')}
                            className="inline-flex items-center rounded-full border border-[var(--border-hairline)] px-3 py-1.5 text-[12.5px] text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)] cursor-pointer"
                          >
                            取消
                          </button>
                        </>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => handleCopyId(it.id)}
                      title="点击复制反馈编号"
                      className="inline-flex items-center gap-1.5 font-mono text-[12px] text-[var(--ink-muted)] transition-colors hover:text-cyan-300 cursor-pointer"
                    >
                      <span>{it.id}</span>
                      {copiedId === it.id ? (
                        <Check className="h-3 w-3 text-emerald-400" width={12} height={12} />
                      ) : (
                        <Clipboard className="h-3 w-3 opacity-65" width={12} height={12} />
                      )}
                    </button>
                  </div>
                </motion.article>
              );
            })}
          </AnimatePresence>
        </div>
      )}

      <LightboxDialog
        open={lightboxOpen}
        images={lightboxImages}
        index={lightboxIdx}
        onIndexChange={setLightboxIdx}
        onClose={() => setLightboxOpen(false)}
      />
    </div>
  );
}

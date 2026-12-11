import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  Clock,
  Loader2,
  Package,
  RefreshCw,
  RotateCcw,
  Shield,
  Trash2,
  XCircle
} from 'lucide-react';
import { sitePath } from '../utils/siteBase';

async function toolsAdminApi(subPath, opts = {}) {
  const res = await fetch(sitePath(`api/tools/admin${subPath}`), {
    credentials: 'same-origin',
    ...opts
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok && data.ok !== false, data };
}

function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  const kb = n / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

export default function ToolsAdminTab({ onAuthError, notify }) {
  const [subTab, setSubTab] = useState('pending'); // 'pending' | 'published' | 'rejected' | 'takenDown' | 'logs'
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [queue, setQueue] = useState({ pending: [], rejected: [], published: [], takenDown: [] });
  const [logs, setLogs] = useState([]);

  const [busyKey, setBusyKey] = useState('');
  const [rejectTarget, setRejectTarget] = useState(null); // { id, author, name }
  const [rejectReason, setRejectReason] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState('');

  const loadAll = async () => {
    setLoading(true);
    setError('');
    try {
      const [qRes, lRes] = await Promise.all([toolsAdminApi('/queue'), toolsAdminApi('/logs?limit=100')]);
      if (qRes.status === 401 || qRes.status === 403 || lRes.status === 401 || lRes.status === 403) {
        onAuthError?.(qRes.status === 401 || qRes.status === 403 ? qRes.status : lRes.status);
        return;
      }
      if (qRes.status === 503 || lRes.status === 503) {
        throw new Error(qRes.data?.message || lRes.data?.message || '无法连接 OJ 验证身份');
      }
      if (!qRes.ok) throw new Error(qRes.data?.message || '读取审核队列失败');
      setQueue({
        pending: qRes.data.pending || [],
        rejected: qRes.data.rejected || [],
        published: qRes.data.published || [],
        takenDown: qRes.data.takenDown || []
      });
      if (lRes.ok) setLogs(lRes.data.items || []);
    } catch (e) {
      setError(e.message || '加载失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleApprove = async (item) => {
    const key = `approve:${item.id}:${item.author}`;
    setBusyKey(key);
    setError('');
    try {
      const res = await toolsAdminApi(`/${encodeURIComponent(item.id)}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ author: item.author })
      });
      if (res.status === 401 || res.status === 403) return onAuthError?.(res.status);
      if (!res.ok) throw new Error(res.data?.message || '审核通过失败');
      notify?.(`已通过「${item.name || item.id}」并上架`, 'ok');
      await loadAll();
    } catch (e) {
      setError(e.message);
      notify?.(e.message || '审核通过失败', 'err');
    } finally {
      setBusyKey('');
    }
  };

  const handleRejectSubmit = async (e) => {
    e.preventDefault();
    if (!rejectTarget) return;
    const reason = rejectReason.trim();
    if (!reason) return;
    setBusyKey(`reject:${rejectTarget.id}:${rejectTarget.author}`);
    setError('');
    try {
      const res = await toolsAdminApi(`/${encodeURIComponent(rejectTarget.id)}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ author: rejectTarget.author, reason })
      });
      if (res.status === 401 || res.status === 403) return onAuthError?.(res.status);
      if (!res.ok) throw new Error(res.data?.message || '驳回失败');
      notify?.(`已驳回「${rejectTarget.name || rejectTarget.id}」`, 'ok');
      setRejectTarget(null);
      setRejectReason('');
      await loadAll();
    } catch (e) {
      setError(e.message);
      notify?.(e.message || '驳回失败', 'err');
    } finally {
      setBusyKey('');
    }
  };

  const handleTakedown = async (item) => {
    setBusyKey(`takedown:${item.id}`);
    setError('');
    try {
      const res = await toolsAdminApi(`/${encodeURIComponent(item.id)}/takedown`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: '管理员下架' })
      });
      if (res.status === 401 || res.status === 403) return onAuthError?.(res.status);
      if (!res.ok) throw new Error(res.data?.message || '下架失败');
      notify?.(`已下架「${item.name || item.id}」`, 'ok');
      await loadAll();
    } catch (e) {
      setError(e.message);
      notify?.(e.message || '下架失败', 'err');
    } finally {
      setBusyKey('');
    }
  };

  const handleRestore = async (item) => {
    setBusyKey(`restore:${item.id}`);
    setError('');
    try {
      const res = await toolsAdminApi(`/${encodeURIComponent(item.id)}/restore`, { method: 'POST' });
      if (res.status === 401 || res.status === 403) return onAuthError?.(res.status);
      if (!res.ok) throw new Error(res.data?.message || '恢复失败');
      notify?.(`已恢复上架「${item.name || item.id}」`, 'ok');
      await loadAll();
    } catch (e) {
      setError(e.message);
      notify?.(e.message || '恢复失败', 'err');
    } finally {
      setBusyKey('');
    }
  };

  const handleDelete = async (id, scope = 'all', author = null) => {
    setBusyKey(`delete:${id}`);
    setError('');
    try {
      const qs = new URLSearchParams({ scope });
      if (author !== null && author !== undefined) qs.set('author', String(author));
      const res = await toolsAdminApi(`/${encodeURIComponent(id)}?${qs.toString()}`, { method: 'DELETE' });
      if (res.status === 401 || res.status === 403) return onAuthError?.(res.status);
      if (!res.ok) throw new Error(res.data?.message || '删除失败');
      notify?.('已删除该工具的相关记录', 'ok');
      setConfirmDeleteId('');
      await loadAll();
    } catch (e) {
      setError(e.message);
      notify?.(e.message || '删除失败', 'err');
    } finally {
      setBusyKey('');
    }
  };

  const tabs = [
    { key: 'pending', label: '待审核', count: queue.pending.length },
    { key: 'published', label: '已上架', count: queue.published.length },
    { key: 'rejected', label: '已驳回', count: queue.rejected.length },
    { key: 'takenDown', label: '已下架', count: queue.takenDown.length },
    { key: 'logs', label: '审计日志', count: logs.length }
  ];

  const activeList =
    subTab === 'pending'
      ? queue.pending
      : subTab === 'published'
        ? queue.published
        : subTab === 'rejected'
          ? queue.rejected
          : subTab === 'takenDown'
            ? queue.takenDown
            : [];

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setSubTab(t.key)}
              className={[
                'inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-[13px] font-medium transition-colors cursor-pointer',
                subTab === t.key
                  ? 'bg-white text-[#050811]'
                  : 'border border-white/10 bg-white/[0.03] text-[var(--ink-secondary)] hover:text-white'
              ].join(' ')}
            >
              <span>{t.label}</span>
              <span
                className={[
                  'px-1.5 py-0.2 rounded-full text-[11px] font-mono',
                  subTab === t.key ? 'bg-black/15 text-[#050811]' : 'bg-white/10 text-[var(--ink-muted)]'
                ].join(' ')}
              >
                {t.count}
              </span>
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={loadAll}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-[13px] border border-white/12 bg-white/5 text-[var(--ink-secondary)] hover:text-white cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          刷新队列
        </button>
      </div>

      {error && (
        <div className="px-4 py-3 rounded-2xl border border-rose-500/35 bg-rose-500/10 text-[13px] text-rose-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Reject Reason Inline Modal */}
      {rejectTarget && (
        <form
          onSubmit={handleRejectSubmit}
          className="p-5 rounded-2xl border border-amber-400/35 bg-amber-500/10 space-y-3"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-[14.5px] font-semibold text-amber-200">
              驳回工具：{rejectTarget.name} ({rejectTarget.id})
            </h3>
            <button
              type="button"
              onClick={() => {
                setRejectTarget(null);
                setRejectReason('');
              }}
              className="text-[12.5px] text-[var(--ink-muted)] hover:text-white cursor-pointer"
            >
              取消
            </button>
          </div>
          <input
            type="text"
            required
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            placeholder="请填写清晰的驳回原因（将展示给提交者）…"
            className="w-full rounded-xl border border-white/15 bg-[#060911]/90 px-3.5 py-2 text-[13.5px] text-white outline-none focus:border-amber-400"
          />
          <div className="flex justify-end gap-2">
            <button
              type="submit"
              disabled={!rejectReason.trim() || Boolean(busyKey)}
              className="px-4 py-1.5 rounded-full text-[13px] font-semibold bg-amber-400 text-[#050811] hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              确认驳回
            </button>
          </div>
        </form>
      )}

      {/* List */}
      {loading && activeList.length === 0 && logs.length === 0 ? (
        <div className="py-16 flex flex-col items-center gap-2 text-[var(--ink-muted)]">
          <Loader2 className="w-6 h-6 animate-spin text-cyan-400" />
          <span className="text-[13px]">加载中…</span>
        </div>
      ) : subTab === 'logs' ? (
        logs.length === 0 ? (
          <div className="py-14 text-center text-[13.5px] text-[var(--ink-muted)] rounded-2xl border border-white/8 bg-white/[0.02]">
            暂无审计日志
          </div>
        ) : (
          <div className="rounded-2xl border border-white/10 bg-[#0b0e17]/70 divide-y divide-white/8 overflow-hidden">
            {logs.map((log) => (
              <div key={log.id} className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-[13px]">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="px-2 py-0.5 rounded-md text-[11px] font-mono bg-white/8 text-cyan-300">
                    {log.action}
                  </span>
                  <span className="font-mono text-[var(--ink-primary)]">{log.toolId}</span>
                  {log.version && <span className="font-mono text-[var(--ink-muted)]">v{log.version}</span>}
                  {(log.reason || log.details) && (
                    <span className="text-[var(--ink-secondary)] truncate max-w-[420px]">
                      — {log.reason || log.details}
                    </span>
                  )}
                </div>
                <span className="text-[11.5px] font-mono text-[var(--ink-muted)]">
                  {formatDateTime(log.timestamp)}
                </span>
              </div>
            ))}
          </div>
        )
      ) : activeList.length === 0 ? (
        <div className="py-14 text-center text-[13.5px] text-[var(--ink-muted)] rounded-2xl border border-white/8 bg-white/[0.02]">
          当前分类下暂无记录
        </div>
      ) : (
        <div className="space-y-3">
          {activeList.map((item) => {
            const rowKey = `${item.id}:${item.author}:${item.version}`;
            const delConfirmKey = `${subTab}:${rowKey}`;
            return (
              <div
                key={rowKey}
                className="p-4 sm:p-5 rounded-2xl border border-white/10 bg-[#0b0e17]/75 flex flex-col md:flex-row md:items-center justify-between gap-4"
              >
                <div className="space-y-1.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Package className="w-4 h-4 text-cyan-400 shrink-0" />
                    <span className="text-[16px] font-semibold text-[var(--ink-primary)]">{item.name}</span>
                    <span className="text-[12px] font-mono text-[var(--ink-muted)]">
                      {item.id} · v{item.version}
                    </span>
                    {Number(item.author) === 991 && (
                      <span className="px-1.5 py-0.5 rounded text-[10.5px] bg-cyan-400/15 text-cyan-300 border border-cyan-400/30">
                        官方
                      </span>
                    )}
                    <span className="text-[12px] text-[var(--ink-muted)]">
                      作者: {item.authorName || `UID ${item.author}`} (UID {item.author})
                    </span>
                  </div>

                  <p className="text-[13px] text-[var(--ink-secondary)] line-clamp-2">
                    {item.summary || item.description || '无描述'}
                  </p>

                  <div className="flex flex-wrap items-center gap-3 text-[11.5px] font-mono text-[var(--ink-muted)]">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      {formatDateTime(item.submittedAt || item.updatedAt)}
                    </span>
                    <span>体积: {formatBytes(item.size)}</span>
                    <span className="inline-flex items-center gap-1">
                      <Shield className="w-3 h-3" />
                      权限: {item.permissions?.length ? item.permissions.join(', ') : '无'}
                    </span>
                    <span>联网: {item.network?.allowed ? (item.network.domains || []).join(', ') || '允许' : '离线'}</span>
                  </div>

                  {item.rejectReason && (
                    <p className="text-[12.5px] text-rose-300 bg-rose-500/10 border border-rose-500/25 rounded-lg px-2.5 py-1 inline-block">
                      驳回原因：{item.rejectReason}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {subTab === 'pending' && (
                    <>
                      <button
                        type="button"
                        disabled={Boolean(busyKey)}
                        onClick={() => handleApprove(item)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-[12.5px] font-semibold bg-emerald-400 text-[#050811] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        通过上架
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(busyKey)}
                        onClick={() => {
                          setRejectTarget(item);
                          setRejectReason('');
                        }}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-[12.5px] font-medium border border-amber-400/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25 cursor-pointer"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        驳回
                      </button>
                    </>
                  )}

                  {subTab === 'published' && (
                    <button
                      type="button"
                      disabled={Boolean(busyKey)}
                      onClick={() => handleTakedown(item)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-[12.5px] font-medium border border-amber-400/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25 cursor-pointer"
                    >
                      <Archive className="w-3.5 h-3.5" />
                      下架
                    </button>
                  )}

                  {subTab === 'takenDown' && (
                    <button
                      type="button"
                      disabled={Boolean(busyKey)}
                      onClick={() => handleRestore(item)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-[12.5px] font-semibold bg-cyan-400 text-[#050811] hover:opacity-90 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      恢复上架
                    </button>
                  )}

                  {confirmDeleteId === delConfirmKey ? (
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={Boolean(busyKey)}
                        onClick={() =>
                          handleDelete(
                            item.id,
                            subTab === 'rejected' ? 'submission' : 'all',
                            subTab === 'rejected' ? item.author : null
                          )
                        }
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-[12px] font-semibold bg-rose-500 text-white cursor-pointer"
                      >
                        <Check className="w-3 h-3" />
                        确认删除
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId('')}
                        className="px-2.5 py-1.5 rounded-full text-[12px] text-[var(--ink-muted)] hover:text-white cursor-pointer"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(delConfirmKey)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-[12.5px] border border-rose-500/35 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      删除
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

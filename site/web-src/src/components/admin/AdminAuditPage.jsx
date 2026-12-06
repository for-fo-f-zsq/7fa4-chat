import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { ChevronLeft, ChevronRight, Filter, ListChecks, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import { adminGet, errorMessage } from '../../utils/adminApi';
import {
  ACTION_LABELS,
  Badge,
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  PageHeader,
  SectionCard,
  actionLabel,
  actionTone,
  formatDateTime
} from './AdminUI';

const PAGE_SIZE = 50;

const ACTION_OPTIONS = ['all', ...Object.keys(ACTION_LABELS)];

function LevelBadge({ level }) {
  if (!level) return <Badge tone="muted">—</Badge>;
  return level === 'dev' ? <Badge tone="rose">dev</Badge> : <Badge tone="indigo">admin</Badge>;
}

function DetailCell({ detail }) {
  if (!detail || typeof detail !== 'object' || Object.keys(detail).length === 0) {
    return <span className="text-[var(--ink-faint)]">—</span>;
  }
  const entries = Object.entries(detail).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (entries.length === 0) return <span className="text-[var(--ink-faint)]">—</span>;
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11.5px] leading-relaxed text-[var(--ink-muted)]">
      {entries.slice(0, 4).map(([k, v]) => (
        <span key={k} className="break-all">
          <span className="text-[var(--ink-faint)]">{k}=</span>
          <span className="text-[var(--ink-secondary)]">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>
        </span>
      ))}
      {entries.length > 4 && <span className="text-[var(--ink-faint)]">+{entries.length - 4}</span>}
    </div>
  );
}

export default function AdminAuditPage() {
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [action, setAction] = useState('all');
  const [uidInput, setUidInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const uid = useMemo(() => {
    const n = Number(uidInput.trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  }, [uidInput]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    const params = new URLSearchParams();
    params.set('limit', String(PAGE_SIZE));
    params.set('offset', String(offset));
    if (action !== 'all') params.set('action', action);
    if (uid != null) params.set('uid', String(uid));
    const r = await adminGet(`/audit?${params.toString()}`);
    if (r.status === 200) {
      setItems(Array.isArray(r.data?.items) ? r.data.items : []);
      setTotal(Number(r.data?.total) || 0);
    } else if (r.status !== 401 && r.status !== 503) {
      setError(errorMessage(r, '审计日志加载失败'));
    }
    setLoading(false);
  }, [action, offset, uid]);

  useEffect(() => {
    load();
  }, [load]);

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.floor(offset / PAGE_SIZE) + 1;
  const hasFilters = action !== 'all' || uid != null;
  const resetFilters = () => {
    setAction('all');
    setUidInput('');
    setOffset(0);
  };

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Audit Log"
        title="审计日志"
        description={`记录所有后台写操作（反馈、工具审核、管理员名单、公告），共 ${total} 条，新操作即时写入 site/data/admin/audit.jsonl。`}
        actions={
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-white/[0.04] px-3.5 py-2 text-[13px] font-medium text-[var(--ink-primary)] transition-colors hover:bg-white/10 disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-cyan-400' : ''}`} width={14} height={14} />
            <span>刷新</span>
          </button>
        }
      />

      <SectionCard
        title={
          <span className="inline-flex items-center gap-2">
            <Filter className="h-3.5 w-3.5 text-cyan-300" width={14} height={14} />
            筛选条件
          </span>
        }
        actions={
          hasFilters ? (
            <button
              type="button"
              onClick={resetFilters}
              className="rounded-full border border-[var(--border-hairline)] px-3 py-1 text-[12px] text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)] cursor-pointer"
            >
              清空筛选
            </button>
          ) : null
        }
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <label className="flex flex-1 items-center gap-2 text-[12.5px] text-[var(--ink-muted)]">
            <span className="whitespace-nowrap">动作类型</span>
            <select
              value={action}
              onChange={(e) => {
                setAction(e.target.value);
                setOffset(0);
              }}
              className="min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[#060911] px-3 py-2 text-[13px] text-[var(--ink-primary)] outline-none transition-colors focus:border-indigo-400/80"
            >
              {ACTION_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>
                  {opt === 'all' ? '全部动作' : actionLabel(opt)}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-1 items-center gap-2 text-[12.5px] text-[var(--ink-muted)]">
            <span className="whitespace-nowrap">操作者 UID</span>
            <span className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-faint)]" width={14} height={14} />
              <input
                type="text"
                inputMode="numeric"
                value={uidInput}
                onChange={(e) => {
                  setUidInput(e.target.value.replace(/[^\d]/g, ''));
                  setOffset(0);
                }}
                placeholder="如 1 或 991"
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[#060911] py-2 pl-8 pr-3 text-[13px] text-[var(--ink-primary)] placeholder:text-[var(--ink-faint)] outline-none transition-colors focus:border-indigo-400/80"
              />
            </span>
          </label>
        </div>
      </SectionCard>

      {error && <ErrorBanner message={error} onRetry={load} />}

      <SectionCard
        title={
          <span className="inline-flex items-center gap-2">
            <ListChecks className="h-3.5 w-3.5 text-indigo-300" width={14} height={14} />
            操作记录
          </span>
        }
        description={total > 0 ? `第 ${page} / ${pageCount} 页` : undefined}
        bodyClassName="p-0"
      >
        {loading && items.length === 0 ? (
          <LoadingBlock label="正在读取审计日志…" />
        ) : items.length === 0 ? (
          <EmptyState
            icon={ShieldCheck}
            title="还没有审计记录"
            description={hasFilters ? '当前筛选条件下没有匹配的操作记录。' : '后台的写操作（审核、删除、名单变更、公告修改）会记录在这里。'}
            action={
              hasFilters ? (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="rounded-full border border-[var(--border-strong)] bg-white/[0.04] px-4 py-1.5 text-[12.5px] text-[var(--ink-primary)] transition-colors hover:bg-white/10 cursor-pointer"
                >
                  清空筛选
                </button>
              ) : null
            }
          />
        ) : (
          <>
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full min-w-[820px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] text-[11.5px] uppercase tracking-[0.08em] text-[var(--ink-faint)]">
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">时间</th>
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">操作者</th>
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">动作</th>
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">目标</th>
                    <th className="px-4 py-2.5 font-medium">详情</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((row, idx) => (
                    <motion.tr
                      key={`${row.ts}-${idx}`}
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      transition={{ duration: 0.18, delay: Math.min(idx, 8) * 0.012 }}
                      className="border-b border-[var(--border-hairline)]/70 align-top transition-colors last:border-0 hover:bg-white/[0.03]"
                    >
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-[12px] tabular-nums text-[var(--ink-muted)]">
                        {formatDateTime(row.ts)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[12.5px] text-[var(--ink-primary)]">{row.uid ?? '—'}</span>
                          <LevelBadge level={row.level} />
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <Badge tone={actionTone(row.action)}>{actionLabel(row.action)}</Badge>
                      </td>
                      <td className="max-w-[220px] break-all px-4 py-3 font-mono text-[12px] text-[var(--ink-secondary)]">
                        {row.target || '—'}
                      </td>
                      <td className="px-4 py-3">
                        <DetailCell detail={row.detail} />
                      </td>
                    </motion.tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="divide-y divide-[var(--border-hairline)]/70 md:hidden">
              {items.map((row, idx) => (
                <div key={`${row.ts}-${idx}`} className="space-y-2 px-4 py-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <Badge tone={actionTone(row.action)}>{actionLabel(row.action)}</Badge>
                    <span className="font-mono text-[11px] tabular-nums text-[var(--ink-faint)]">{formatDateTime(row.ts)}</span>
                  </div>
                  <div className="flex items-center gap-2 text-[12px] text-[var(--ink-muted)]">
                    <span className="font-mono text-[var(--ink-primary)]">{row.uid ?? '—'}</span>
                    <LevelBadge level={row.level} />
                    {row.target && <span className="truncate font-mono text-[11.5px] text-[var(--ink-faint)]">{row.target}</span>}
                  </div>
                  <DetailCell detail={row.detail} />
                </div>
              ))}
            </div>
          </>
        )}

        {total > PAGE_SIZE && (
          <div className="flex items-center justify-between gap-3 border-t border-[var(--border-hairline)] px-4 py-3">
            <span className="text-[12px] text-[var(--ink-muted)]">
              共 {total} 条 · 第 {page} / {pageCount} 页
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
                disabled={offset === 0 || loading}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-strong)] px-3 py-1.5 text-[12.5px] text-[var(--ink-primary)] transition-colors hover:bg-white/10 disabled:opacity-40 cursor-pointer"
              >
                <ChevronLeft className="h-3.5 w-3.5" width={14} height={14} />
                上一页
              </button>
              <button
                type="button"
                onClick={() => setOffset((o) => (o + PAGE_SIZE < total ? o + PAGE_SIZE : o))}
                disabled={offset + PAGE_SIZE >= total || loading}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-strong)] px-3 py-1.5 text-[12.5px] text-[var(--ink-primary)] transition-colors hover:bg-white/10 disabled:opacity-40 cursor-pointer"
              >
                下一页
                <ChevronRight className="h-3.5 w-3.5" width={14} height={14} />
              </button>
            </div>
          </div>
        )}
      </SectionCard>
    </div>
  );
}

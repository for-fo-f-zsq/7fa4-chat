import { useEffect, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Clock,
  Download,
  Heart,
  Inbox,
  Megaphone,
  Package,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Users
} from 'lucide-react';
import { adminGet } from '../../utils/adminApi';
import {
  AdminCard,
  Badge,
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  PageHeader,
  SectionCard,
  StatCard,
  actionLabel,
  actionTone,
  formatShortTime
} from './AdminUI';

const EMPTY_SUMMARY = {
  feedback: { total: 0, pending: 0, handled: 0 },
  tools: {
    pendingReview: 0,
    published: 0,
    takenDown: 0,
    rejected: 0,
    totalTools: 0,
    totalSubmissions: 0,
    totalDownloads: 0
  },
  admins: { dev: 0, admin: 0 },
  recentAudit: []
};

const QUICK_ENTRIES = [
  { id: 'feedback', label: '反馈管理', hint: '处理用户意见与截图', icon: Inbox, tone: 'text-indigo-300' },
  { id: 'tools', label: '工具审核', hint: '审核、上架与下架工具', icon: Package, tone: 'text-cyan-300' },
  { id: 'sponsors', label: '赞助与赞赏', hint: '维护赞助名单与赞赏码', icon: Heart, tone: 'text-emerald-300' },
  { id: 'audit', label: '审计日志', hint: '追踪全部后台写操作', icon: ScrollText, tone: 'text-amber-300' },
  { id: 'announcement', label: '公告与备忘录', hint: '站点公告 / 个人备忘', icon: Megaphone, tone: 'text-violet-300' }
];

export default function AdminOverview({ user, navigate, notify }) {
  const [summary, setSummary] = useState(EMPTY_SUMMARY);
  const [announcement, setAnnouncement] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const [s, a] = await Promise.all([adminGet('/summary'), adminGet('/announcement')]);
      if (s.status === 200 && s.data?.success) {
        setSummary({
          feedback: { ...EMPTY_SUMMARY.feedback, ...(s.data.feedback || {}) },
          tools: { ...EMPTY_SUMMARY.tools, ...(s.data.tools || {}) },
          admins: { ...EMPTY_SUMMARY.admins, ...(s.data.admins || {}) },
          recentAudit: Array.isArray(s.data.recentAudit) ? s.data.recentAudit : []
        });
      } else if (s.status !== 401 && s.status !== 503) {
        setError(s.data?.error?.message || '概览数据加载失败');
      }
      if (a.status === 200 && a.data?.success) setAnnouncement(a.data.announcement || null);
    } catch {
      setError('概览数据加载失败，请稍后重试');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const entries =
    user?.level === 'dev'
      ? [...QUICK_ENTRIES, { id: 'admins', label: '管理员管理', hint: '维护 dev / admin 名单', icon: Users, tone: 'text-rose-300' }]
      : QUICK_ENTRIES;

  const recent = summary.recentAudit;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Overview"
        title={`欢迎回来，${user?.name || `UID ${user?.uid}`}`}
        description="这里是 7FA4 站点后台概览。你可以快速掌握反馈、工具商店与管理员名单的动态，并进入各管理模块。"
        actions={
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-white/[0.04] px-3.5 py-2 text-[13px] font-medium text-[var(--ink-primary)] transition-colors hover:bg-white/10 disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-cyan-400' : ''}`} width={14} height={14} />
            <span>刷新数据</span>
          </button>
        }
      />

      {error && <ErrorBanner message={error} onRetry={load} />}

      {loading ? (
        <LoadingBlock label="正在汇总站务数据…" />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
            <StatCard label="反馈总数" value={summary.feedback.total} icon={Inbox} tone="indigo" />
            <StatCard label="待处理反馈" value={summary.feedback.pending} icon={Clock} tone="rose" hint="需要尽快跟进" />
            <StatCard label="已处理反馈" value={summary.feedback.handled} icon={CheckCircle2} tone="emerald" />
            <StatCard label="工具待审核" value={summary.tools.pendingReview} icon={ShieldCheck} tone="amber" />
            <StatCard
              label="已上架工具"
              value={summary.tools.published}
              hint={`累计下载 ${summary.tools.totalDownloads ?? 0} 次`}
              icon={Download}
              tone="cyan"
            />
            <StatCard
              label="管理员人数"
              value={(summary.admins.dev || 0) + (summary.admins.admin || 0)}
              hint={`dev ${summary.admins.dev || 0} · admin ${summary.admins.admin || 0}`}
              icon={Users}
              tone="violet"
            />
          </div>

          {announcement?.text && (
            <AdminCard className="border-amber-400/25 bg-amber-400/[0.04] p-4">
              <div className="flex items-start gap-2.5">
                <Megaphone className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" width={16} height={16} />
                <div className="min-w-0">
                  <p className="text-[12px] font-medium text-amber-200/90">站点公告</p>
                  <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                    {announcement.text}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => navigate('announcement')}
                  className="ml-auto shrink-0 text-[12px] text-amber-200/80 hover:text-amber-100 cursor-pointer"
                >
                  查看全部
                </button>
              </div>
            </AdminCard>
          )}

          <div className="grid grid-cols-1 gap-5 xl:grid-cols-[1.35fr_1fr]">
            <SectionCard
              title="最近动态"
              description="最近 10 条后台写操作审计记录"
              actions={
                <button
                  type="button"
                  onClick={() => navigate('audit')}
                  className="inline-flex items-center gap-1 text-[12.5px] text-[var(--ink-muted)] transition-colors hover:text-cyan-300 cursor-pointer"
                >
                  全部日志 <ArrowRight className="h-3.5 w-3.5" width={14} height={14} />
                </button>
              }
            >
              {recent.length === 0 ? (
                <EmptyState icon={ScrollText} title="暂无审计动态" description="后台的写操作会自动记录在这里。" />
              ) : (
                <ul className="divide-y divide-white/[0.06]">
                  {recent.map((item, idx) => (
                    <li key={`${item.ts}-${idx}`} className="flex flex-wrap items-center gap-2.5 py-2.5 text-[13px]">
                      <Badge tone={actionTone(item.action)}>{actionLabel(item.action)}</Badge>
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--ink-secondary)]">
                        {item.target || '—'}
                      </span>
                      <span className="font-mono text-[11.5px] text-[var(--ink-muted)]">UID {item.uid}</span>
                      <span className="font-mono text-[11.5px] text-[var(--ink-faint)]">{formatShortTime(item.ts)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </SectionCard>

            <SectionCard title="快捷入口" description="常用管理模块">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-1">
                {entries.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => navigate(entry.id)}
                    className="group flex items-center gap-3 rounded-xl border border-[var(--border-hairline)] bg-white/[0.02] px-3.5 py-3 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-white/[0.05] cursor-pointer"
                  >
                    <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-white/10 bg-white/[0.03] ${entry.tone}`}>
                      <entry.icon className="h-4 w-4" width={16} height={16} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[13.5px] font-medium text-[var(--ink-primary)]">{entry.label}</span>
                      <span className="mt-0.5 block truncate text-[11.5px] text-[var(--ink-muted)]">{entry.hint}</span>
                    </span>
                    <ArrowRight className="h-4 w-4 shrink-0 text-[var(--ink-faint)] transition-transform group-hover:translate-x-0.5 group-hover:text-cyan-300" width={16} height={16} />
                  </button>
                ))}
              </div>
            </SectionCard>
          </div>
        </>
      )}
    </div>
  );
}

import { Loader2, TriangleAlert } from 'lucide-react';

export function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatShortTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const BADGE_TONES = {
  indigo: 'border-indigo-400/35 bg-indigo-500/15 text-indigo-300',
  cyan: 'border-cyan-400/35 bg-cyan-500/15 text-cyan-300',
  emerald: 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300',
  amber: 'border-amber-400/35 bg-amber-500/15 text-amber-200',
  rose: 'border-rose-400/35 bg-rose-500/15 text-rose-300',
  violet: 'border-violet-400/35 bg-violet-500/15 text-violet-300',
  muted: 'border-white/12 bg-white/[0.05] text-[var(--ink-secondary)]'
};

export function Badge({ tone = 'muted', className = '', children }) {
  return (
    <span
      className={[
        'inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border text-[11.5px] font-medium whitespace-nowrap',
        BADGE_TONES[tone] || BADGE_TONES.muted,
        className
      ].join(' ')}
    >
      {children}
    </span>
  );
}

export function AdminCard({ className = '', children, ...rest }) {
  return (
    <div
      {...rest}
      className={[
        'rounded-2xl border border-[var(--border-hairline)] bg-[#0b0e17]/80 shadow-[0_18px_48px_-32px_rgba(0,0,0,0.9)]',
        className
      ].join(' ')}
    >
      {children}
    </div>
  );
}

export function SectionCard({ title, description, actions, children, className = '', bodyClassName = '' }) {
  return (
    <AdminCard className={className}>
      {(title || actions) && (
        <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-5 pb-3">
          <div className="min-w-0">
            {title && <h2 className="text-[16px] font-semibold text-[var(--ink-primary)]">{title}</h2>}
            {description && <p className="mt-1 text-[12.5px] text-[var(--ink-muted)] leading-relaxed">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
        </div>
      )}
      <div className={['px-5 pb-5', title || actions ? '' : 'pt-5', bodyClassName].join(' ')}>{children}</div>
    </AdminCard>
  );
}

export function PageHeader({ eyebrow, title, description, actions }) {
  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        {eyebrow && <p className="mb-1.5 font-mono text-[11px] tracking-[0.22em] text-[var(--ink-faint)] uppercase">{eyebrow}</p>}
        <h1 className="text-[24px] sm:text-[27px] font-bold tracking-tight text-[var(--ink-primary)]">{title}</h1>
        {description && <p className="mt-2 max-w-[720px] text-[13px] leading-relaxed text-[var(--ink-muted)]">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
    </div>
  );
}

const STAT_TONES = {
  indigo: { text: 'text-indigo-300', ring: 'border-indigo-400/30', glow: 'bg-indigo-500/10' },
  cyan: { text: 'text-cyan-300', ring: 'border-cyan-400/30', glow: 'bg-cyan-500/10' },
  emerald: { text: 'text-emerald-300', ring: 'border-emerald-400/30', glow: 'bg-emerald-500/10' },
  amber: { text: 'text-amber-300', ring: 'border-amber-400/30', glow: 'bg-amber-500/10' },
  violet: { text: 'text-violet-300', ring: 'border-violet-400/30', glow: 'bg-violet-500/10' },
  rose: { text: 'text-rose-300', ring: 'border-rose-400/30', glow: 'bg-rose-500/10' }
};

export function StatCard({ label, value, hint, icon: Icon, tone = 'indigo' }) {
  const t = STAT_TONES[tone] || STAT_TONES.indigo;
  return (
    <AdminCard className="p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[12.5px] font-medium text-[var(--ink-muted)]">{label}</p>
          <p className={`mt-2 font-mono text-[26px] leading-none font-semibold tabular-nums ${t.text}`}>{value}</p>
          {hint && <p className="mt-2 text-[11.5px] leading-relaxed text-[var(--ink-faint)]">{hint}</p>}
        </div>
        {Icon && (
          <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-xl border ${t.ring} ${t.glow} ${t.text}`}>
            <Icon className="h-4.5 w-4.5" width={18} height={18} />
          </span>
        )}
      </div>
    </AdminCard>
  );
}

export function LoadingBlock({ label = '加载中…', className = '' }) {
  return (
    <div className={['flex flex-col items-center justify-center gap-3 py-14 text-[var(--ink-muted)]', className].join(' ')}>
      <Loader2 className="h-6 w-6 animate-spin text-indigo-400" />
      <span className="font-mono text-[12.5px]">{label}</span>
      <div className="mt-1 w-full max-w-[420px] space-y-2">
        <div className="h-2.5 rounded-full bg-white/[0.06] animate-pulse" />
        <div className="h-2.5 w-4/5 rounded-full bg-white/[0.05] animate-pulse" />
        <div className="h-2.5 w-3/5 rounded-full bg-white/[0.04] animate-pulse" />
      </div>
    </div>
  );
}

export function EmptyState({ icon: Icon, title, description, action, className = '' }) {
  return (
    <div className={['flex flex-col items-center justify-center gap-2.5 py-14 px-6 text-center', className].join(' ')}>
      {Icon && <Icon className="h-8 w-8 text-[var(--ink-faint)]" width={32} height={32} />}
      <p className="text-[14px] font-medium text-[var(--ink-secondary)]">{title}</p>
      {description && <p className="max-w-[460px] text-[12.5px] leading-relaxed text-[var(--ink-muted)]">{description}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function ErrorBanner({ message, onRetry, className = '' }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className={[
        'flex flex-wrap items-center gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-[13px] text-rose-200',
        className
      ].join(' ')}
    >
      <TriangleAlert className="h-4 w-4 shrink-0 text-rose-400" width={16} height={16} />
      <span className="min-w-0 flex-1">{message}</span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="rounded-full border border-rose-400/40 px-3 py-1 text-[12px] font-medium hover:bg-rose-500/20 cursor-pointer"
        >
          重试
        </button>
      )}
    </div>
  );
}

export function InfoBanner({ children, tone = 'cyan', className = '' }) {
  const tones = {
    cyan: 'border-cyan-400/25 bg-cyan-500/8 text-cyan-100/90',
    amber: 'border-amber-400/30 bg-amber-500/10 text-amber-100/90',
    indigo: 'border-indigo-400/30 bg-indigo-500/10 text-indigo-100/90',
    violet: 'border-violet-400/30 bg-violet-500/10 text-violet-100/90'
  };
  return (
    <div className={['rounded-xl border px-4 py-3 text-[12.5px] leading-relaxed', tones[tone] || tones.cyan, className].join(' ')}>
      {children}
    </div>
  );
}

export const ACTION_LABELS = {
  'feedback.status': '反馈状态变更',
  'feedback.delete': '删除反馈',
  'tools.approve': '工具审核通过',
  'tools.reject': '工具驳回',
  'tools.takedown': '工具下架',
  'tools.restore': '工具恢复上架',
  'tools.delete': '删除工具',
  'admin.add': '添加管理员',
  'admin.update': '调整管理员级别',
  'admin.remove': '移除管理员',
  'announcement.update': '更新站点公告',
  'sponsors.update': '更新赞助名单',
  'donate-qr.update': '更新赞赏码',
  'donate-qr.delete': '删除赞赏码'
};

export function actionTone(action = '') {
  if (action.startsWith('feedback.')) return 'indigo';
  if (action.startsWith('tools.')) return 'cyan';
  if (action.startsWith('admin.')) return 'violet';
  if (action.startsWith('announcement.')) return 'amber';
  if (action.startsWith('sponsors.')) return 'emerald';
  if (action.startsWith('donate-qr.')) return 'rose';
  return 'muted';
}

export function actionLabel(action) {
  return ACTION_LABELS[action] || action || '未知操作';
}

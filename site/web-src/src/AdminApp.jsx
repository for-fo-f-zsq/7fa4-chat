import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Activity,
  AlertTriangle,
  ChevronRight,
  ClipboardList,
  ExternalLink,
  Heart,
  LayoutDashboard,
  Loader2,
  LogIn,
  Megaphone,
  Menu,
  MessageSquare,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Users,
  Wrench,
  X,
  Zap
} from 'lucide-react';
import AdminOverview from './components/admin/AdminOverview';
import AdminFeedbackPage from './components/admin/AdminFeedbackPage';
import AdminToolsPage from './components/admin/AdminToolsPage';
import AdminSponsorPage from './components/admin/AdminSponsorPage';
import AdminAuditPage from './components/admin/AdminAuditPage';
import AdminAdminsPage from './components/admin/AdminAdminsPage';
import AdminAnnouncementPage from './components/admin/AdminAnnouncementPage';
import { Badge } from './components/admin/AdminUI';
import { adminGet } from './utils/adminApi';

const SECTIONS = [
  {
    id: 'overview',
    label: '概览',
    description: '数据总览与最近动态',
    icon: LayoutDashboard,
    devOnly: false
  },
  {
    id: 'feedback',
    label: '反馈管理',
    description: '处理用户反馈与截图',
    icon: MessageSquare,
    devOnly: false
  },
  {
    id: 'tools',
    label: '工具审核',
    description: '审核、上下架与删除工具',
    icon: Wrench,
    devOnly: false
  },
  {
    id: 'sponsors',
    label: '赞助与赞赏',
    description: '维护赞助名单与赞赏码',
    icon: Heart,
    devOnly: false
  },
  {
    id: 'audit',
    label: '审计日志',
    description: '后台写操作记录',
    icon: Activity,
    devOnly: false
  },
  {
    id: 'admins',
    label: '管理员管理',
    description: 'dev / admin 名单',
    icon: Users,
    devOnly: true
  },
  {
    id: 'announcement',
    label: '公告与备忘录',
    description: '站点公告与个人备忘',
    icon: Megaphone,
    devOnly: false
  }
];

const SECTION_IDS = SECTIONS.map((s) => s.id);

function readHashSection() {
  if (typeof window === 'undefined') return 'overview';
  const raw = (window.location.hash || '').replace(/^#\/?/, '').trim();
  return SECTION_IDS.includes(raw) ? raw : 'overview';
}

function LevelBadge({ level }) {
  return level === 'dev' ? (
    <Badge tone="rose" className="inline-flex items-center gap-1">
      <ShieldCheck className="h-2.5 w-2.5" width={10} height={10} />
      开发者 dev
    </Badge>
  ) : (
    <Badge tone="indigo" className="inline-flex items-center gap-1">
      <Sparkles className="h-2.5 w-2.5" width={10} height={10} />
      管理员 admin
    </Badge>
  );
}

function StatePanel({ icon: Icon, tone = 'indigo', title, description, children }) {
  const toneClasses = {
    indigo: 'border-indigo-400/25 bg-indigo-500/[0.07] text-indigo-300',
    rose: 'border-rose-400/25 bg-rose-500/[0.07] text-rose-300',
    amber: 'border-amber-400/25 bg-amber-500/[0.07] text-amber-300'
  };
  return (
    <div className="flex min-h-screen items-center justify-center px-4 py-16">
      <motion.div
        initial={{ opacity: 0, y: 14, scale: 0.985 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.28, ease: 'easeOut' }}
        className="w-full max-w-lg rounded-3xl border border-[var(--border-hairline)] bg-[#080b13]/92 p-8 text-center shadow-[0_30px_120px_-40px_rgba(3,4,7,0.95)] backdrop-blur-xl sm:p-10"
      >
        <div className={`mx-auto grid h-14 w-14 place-items-center rounded-2xl border ${toneClasses[tone]}`}>
          <Icon className="h-6 w-6" width={24} height={24} />
        </div>
        <h1 className="mt-5 text-[21px] font-semibold tracking-tight text-[var(--ink-primary)]">{title}</h1>
        <p className="mx-auto mt-2.5 max-w-md text-[13.5px] leading-relaxed text-[var(--ink-muted)]">{description}</p>
        <div className="mt-6 flex flex-col items-center justify-center gap-2.5 sm:flex-row">{children}</div>
      </motion.div>
    </div>
  );
}

function Toasts({ items, onDismiss }) {
  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-4 z-[80] flex flex-col items-center gap-2 sm:inset-x-auto sm:right-6 sm:items-end">
      <AnimatePresence initial={false}>
        {items.map((t) => (
          <motion.div
            key={t.id}
            layout
            initial={{ opacity: 0, y: 10, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.98 }}
            className={[
              'pointer-events-auto flex w-full max-w-sm items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-[12.5px] shadow-lg backdrop-blur-md',
              t.tone === 'err'
                ? 'border-rose-400/35 bg-rose-950/70 text-rose-100'
                : t.tone === 'info'
                  ? 'border-cyan-400/30 bg-cyan-950/70 text-cyan-50'
                  : 'border-emerald-400/30 bg-emerald-950/70 text-emerald-50'
            ].join(' ')}
          >
            <span className="mt-[2px] shrink-0">
              {t.tone === 'err' ? (
                <AlertTriangle className="h-3.5 w-3.5" width={14} height={14} />
              ) : t.tone === 'info' ? (
                <Zap className="h-3.5 w-3.5" width={14} height={14} />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" width={14} height={14} />
              )}
            </span>
            <span className="min-w-0 flex-1 break-words leading-relaxed">{t.message}</span>
            <button
              type="button"
              onClick={() => onDismiss(t.id)}
              aria-label="关闭提示"
              className="shrink-0 rounded p-0.5 opacity-70 transition-opacity hover:opacity-100 cursor-pointer"
            >
              <X className="h-3 w-3" width={12} height={12} />
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

export default function AdminApp() {
  const [phase, setPhase] = useState('checking');
  const [user, setUser] = useState(null);
  const [errorDetail, setErrorDetail] = useState('');
  const [section, setSection] = useState(readHashSection);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [refreshingUser, setRefreshingUser] = useState(false);
  const [announcement, setAnnouncement] = useState(null);
  const [announcementDismissed, setAnnouncementDismissed] = useState(false);
  const [toasts, setToasts] = useState([]);
  const toastSeq = useRef(0);
  const toastTimers = useRef(new Map());

  const notify = useCallback((message, tone = 'ok') => {
    if (!message) return;
    const id = ++toastSeq.current;
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    const timer = window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
      toastTimers.current.delete(id);
    }, 4200);
    toastTimers.current.set(id, timer);
  }, []);

  const dismissToast = useCallback((id) => {
    const timer = toastTimers.current.get(id);
    if (timer) window.clearTimeout(timer);
    toastTimers.current.delete(id);
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  useEffect(() => {
    const timers = toastTimers.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);

  const applyAuthStatus = useCallback((status, data) => {
    if (status === 401) {
      setPhase('unauthorized');
      return;
    }
    if (status === 503) {
      setPhase('ojdown');
      return;
    }
    if (status === 403) {
      setPhase('forbidden');
      setErrorDetail(data?.error?.message || '');
    }
  }, []);

  const resolveIdentity = useCallback(
    async (silent = false) => {
      if (silent) setRefreshingUser(true);
      else setPhase('checking');
      const r = await adminGet('/me');
      if (!silent) setRefreshingUser(false);
      setRefreshingUser(false);
      if (r.status === 200 && r.data?.user) {
        setUser(r.data.user);
        setPhase('ready');
        setErrorDetail('');
        return r.data.user;
      }
      setUser(null);
      applyAuthStatus(r.status, r.data);
      if (r.networkError) setPhase('ojdown');
      else if (![401, 403, 503].includes(r.status)) setPhase('error');
      return null;
    },
    [applyAuthStatus]
  );

  useEffect(() => {
    resolveIdentity();
    const onAuthError = (event) => {
      const status = Number(event?.detail?.status) || 401;
      if (status === 503) setPhase('ojdown');
      else if (status === 403) setPhase('forbidden');
      else setPhase('unauthorized');
      setUser(null);
    };
    const onOjDown = () => setPhase('ojdown');
    window.addEventListener('admin:auth-error', onAuthError);
    window.addEventListener('admin:oj-down', onOjDown);
    return () => {
      window.removeEventListener('admin:auth-error', onAuthError);
      window.removeEventListener('admin:oj-down', onOjDown);
    };
  }, [resolveIdentity]);

  useEffect(() => {
    if (phase !== 'ready') return;
    let cancelled = false;
    (async () => {
      const r = await adminGet('/announcement');
      if (cancelled || r.status !== 200) return;
      const text = r.data?.announcement?.text || '';
      if (text) setAnnouncement(r.data.announcement);
    })();
    return () => {
      cancelled = true;
    };
  }, [phase]);

  useEffect(() => {
    if (phase !== 'ready') return;
    if (user?.level !== 'dev' && section === 'admins') {
      setSection('overview');
    }
  }, [phase, user, section]);

  useEffect(() => {
    if (phase !== 'ready') return;
    const onHashChange = () => {
      const next = readHashSection();
      if (next === 'admins' && user?.level !== 'dev') return;
      setSection(next);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [phase, user]);

  const navigate = useCallback(
    (nextId) => {
      if (!SECTION_IDS.includes(nextId)) return;
      if (nextId === 'admins' && user?.level !== 'dev') {
        notify('管理员管理仅开发者 dev 可访问', 'err');
        return;
      }
      setSection(nextId);
      setSidebarOpen(false);
      try {
        window.history.replaceState(null, '', `#/${nextId}`);
      } catch {
        window.location.hash = `#/${nextId}`;
      }
    },
    [user, notify]
  );

  const visibleSections = useMemo(
    () => SECTIONS.filter((s) => !s.devOnly || user?.level === 'dev'),
    [user]
  );
  const activeSection = SECTIONS.find((s) => s.id === section) || SECTIONS[0];

  const openOjLogin = () => {
    try {
      window.open(`${window.location.origin}/`, '_blank', 'noopener');
    } catch {
      window.location.href = '/';
    }
  };

  if (phase === 'checking') {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 px-4">
        <div className="relative">
          <div className="absolute -inset-6 rounded-full bg-indigo-500/15 blur-2xl" />
          <Loader2 className="relative h-8 w-8 animate-spin text-indigo-300" width={32} height={32} />
        </div>
        <p className="text-[13px] tracking-wide text-[var(--ink-muted)]">正在验证 7FA4 OJ 登录态…</p>
      </div>
    );
  }

  if (phase === 'unauthorized') {
    return (
      <StatePanel
        icon={LogIn}
        tone="indigo"
        title="未检测到 7FA4 OJ 登录态"
        description="管理后台已改为直接校验 7FA4 OJ 登录态。请先在 OJ 站点登录，然后回到本页刷新。"
      >
        <button
          type="button"
          onClick={openOjLogin}
          className="inline-flex cursor-pointer items-center gap-2 rounded-full bg-indigo-500 px-5 py-2.5 text-[13px] font-semibold text-white transition-all hover:brightness-110"
        >
          <ExternalLink className="h-3.5 w-3.5" width={14} height={14} />
          前往 OJ 登录
        </button>
        <button
          type="button"
          onClick={() => resolveIdentity()}
          className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-[var(--border-strong)] bg-white/[0.04] px-5 py-2.5 text-[13px] font-medium text-[var(--ink-primary)] transition-colors hover:bg-white/10"
        >
          <RefreshCw className="h-3.5 w-3.5" width={14} height={14} />
          刷新重试
        </button>
      </StatePanel>
    );
  }

  if (phase === 'forbidden') {
    return (
      <StatePanel
        icon={ShieldCheck}
        tone="amber"
        title="当前 OJ 账号没有后台权限"
        description={
          errorDetail ||
          '你的 7FA4 OJ 账号已验证，但不在管理员名单中。如需访问后台，请联系开发者（dev）将你的 OJ UID 加入管理员名单。'
        }
      >
        <button
          type="button"
          onClick={() => resolveIdentity()}
          className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-[var(--border-strong)] bg-white/[0.04] px-5 py-2.5 text-[13px] font-medium text-[var(--ink-primary)] transition-colors hover:bg-white/10"
        >
          <RefreshCw className="h-3.5 w-3.5" width={14} height={14} />
          重新检测身份
        </button>
      </StatePanel>
    );
  }

  if (phase === 'ojdown') {
    return (
      <StatePanel
        icon={AlertTriangle}
        tone="rose"
        title="无法连接 OJ 验证身份"
        description="后台需要向 7FA4 OJ 校验你的登录态，但 OJ 服务当前不可达或响应超时（3 秒）。请确认 OJ 服务正常运行后重试。"
      >
        <button
          type="button"
          onClick={() => resolveIdentity()}
          className="inline-flex cursor-pointer items-center gap-2 rounded-full bg-indigo-500 px-5 py-2.5 text-[13px] font-semibold text-white transition-all hover:brightness-110"
        >
          <RefreshCw className="h-3.5 w-3.5" width={14} height={14} />
          重新验证
        </button>
      </StatePanel>
    );
  }

  if (phase === 'error' || !user) {
    return (
      <StatePanel
        icon={AlertTriangle}
        tone="rose"
        title="身份验证失败"
        description="读取后台身份时发生异常，请稍后重试。若问题持续存在，请检查 site 服务端日志与 OJ 服务状态。"
      >
        <button
          type="button"
          onClick={() => resolveIdentity()}
          className="inline-flex cursor-pointer items-center gap-2 rounded-full bg-indigo-500 px-5 py-2.5 text-[13px] font-semibold text-white transition-all hover:brightness-110"
        >
          <RefreshCw className="h-3.5 w-3.5" width={14} height={14} />
          重试
        </button>
      </StatePanel>
    );
  }

  return (
    <div className="min-h-screen text-[var(--ink-primary)]">
      <div className="pointer-events-none fixed inset-0 -z-10 overflow-hidden">
        <div className="absolute -left-40 -top-40 h-[420px] w-[420px] rounded-full bg-indigo-600/10 blur-[120px]" />
        <div className="absolute -right-32 top-1/3 h-[380px] w-[380px] rounded-full bg-cyan-500/[0.07] blur-[120px]" />
        <div className="absolute bottom-0 left-1/3 h-[320px] w-[520px] rounded-full bg-violet-600/[0.06] blur-[120px]" />
      </div>

      {sidebarOpen && (
        <button
          type="button"
          aria-label="关闭导航"
          onClick={() => setSidebarOpen(false)}
          className="fixed inset-0 z-40 cursor-default bg-black/60 backdrop-blur-sm lg:hidden"
        />
      )}

      <aside
        className={[
          'fixed inset-y-0 left-0 z-50 flex w-[264px] flex-col border-r border-[var(--border-hairline)] bg-[#05070c]/95 backdrop-blur-xl transition-transform duration-200 ease-out lg:translate-x-0',
          sidebarOpen ? 'translate-x-0' : '-translate-x-full'
        ].join(' ')}
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="grid h-9 w-9 place-items-center rounded-xl border border-indigo-400/30 bg-indigo-500/15 text-indigo-200">
            <Zap className="h-4 w-4" width={16} height={16} />
          </div>
          <div className="min-w-0">
            <div className="truncate text-[14px] font-semibold tracking-tight">7FA4 管理控制台</div>
            <div className="text-[10.5px] uppercase tracking-[0.16em] text-[var(--ink-faint)]">Admin Console</div>
          </div>
          <button
            type="button"
            onClick={() => setSidebarOpen(false)}
            aria-label="关闭导航"
            className="ml-auto rounded-lg p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-white/10 hover:text-[var(--ink-primary)] lg:hidden cursor-pointer"
          >
            <X className="h-4 w-4" width={16} height={16} />
          </button>
        </div>

        <nav aria-label="后台导航" className="flex-1 overflow-y-auto px-3 py-4">
          <div className="mb-2 px-2 text-[10.5px] uppercase tracking-[0.14em] text-[var(--ink-faint)]">管理</div>
          <ul className="space-y-1">
            {visibleSections.map((item) => {
              const active = item.id === activeSection.id;
              const Icon = item.icon;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => navigate(item.id)}
                    aria-current={active ? 'page' : undefined}
                    className={[
                      'group flex w-full cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-all',
                      active
                        ? 'border-indigo-400/30 bg-indigo-500/[0.14] text-[var(--ink-primary)] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]'
                        : 'border-transparent text-[var(--ink-muted)] hover:bg-white/[0.045] hover:text-[var(--ink-primary)]'
                    ].join(' ')}
                  >
                    <Icon
                      className={`h-4 w-4 shrink-0 ${active ? 'text-indigo-300' : 'text-[var(--ink-faint)] group-hover:text-[var(--ink-secondary)]'}`}
                      width={16}
                      height={16}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium">{item.label}</span>
                      <span className="block truncate text-[10.5px] text-[var(--ink-faint)]">{item.description}</span>
                    </span>
                    {item.devOnly && <Badge tone="rose">dev</Badge>}
                  </button>
                </li>
              );
            })}
          </ul>

          <div className="mt-6 rounded-xl border border-[var(--border-hairline)] bg-white/[0.02] p-3.5">
            <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--ink-secondary)]">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-300" width={14} height={14} />
              OJ 身份直连
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--ink-faint)]">
              后台每次请求都会向 7FA4 OJ 校验 Cookie，权限以管理员名单为准，无需额外口令。
            </p>
          </div>
        </nav>

        <div className="border-t border-[var(--border-hairline)] px-4 py-3.5 text-[10.5px] text-[var(--ink-faint)]">
          7FA4 Chat · Admin
        </div>
      </aside>

      <div className="lg:pl-[264px]">
        <header className="sticky top-0 z-30 border-b border-[var(--border-hairline)] bg-[#05070c]/80 backdrop-blur-xl">
          <div className="flex items-center gap-3 px-4 py-3 sm:px-6">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              aria-label="打开导航"
              className="rounded-lg border border-[var(--border-hairline)] p-2 text-[var(--ink-secondary)] transition-colors hover:bg-white/10 hover:text-[var(--ink-primary)] lg:hidden cursor-pointer"
            >
              <Menu className="h-4 w-4" width={16} height={16} />
            </button>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--ink-faint)]">
                <span>管理后台</span>
                <ChevronRight className="h-3 w-3" width={12} height={12} />
                <span className="truncate text-[var(--ink-secondary)]">{activeSection.label}</span>
              </div>
              <h1 className="truncate text-[15px] font-semibold tracking-tight text-[var(--ink-primary)]">{activeSection.label}</h1>
            </div>

            <div className="flex items-center gap-2 sm:gap-3">
              <div className="hidden items-center gap-2.5 rounded-full border border-[var(--border-hairline)] bg-white/[0.03] px-3 py-1.5 sm:flex">
                <span className="grid h-6 w-6 place-items-center rounded-full bg-indigo-500/20 text-[10.5px] font-semibold text-indigo-200">
                  {String(user.name || user.uid).slice(0, 1).toUpperCase()}
                </span>
                <span className="max-w-[150px] truncate text-[12.5px] font-medium text-[var(--ink-primary)]">{user.name}</span>
                <span className="font-mono text-[11px] text-[var(--ink-faint)]">uid={user.uid}</span>
                <LevelBadge level={user.level} />
              </div>

              <button
                type="button"
                onClick={() => resolveIdentity(true)}
                disabled={refreshingUser}
                title="重新校验 OJ 身份"
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-white/[0.03] px-2.5 py-1.5 text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-white/10 hover:text-[var(--ink-primary)] disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshingUser ? 'animate-spin text-cyan-300' : ''}`} width={14} height={14} />
                <span className="hidden sm:inline">重新校验</span>
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2 border-t border-[var(--border-hairline)]/70 px-4 py-1.5 sm:px-6 sm:hidden">
            <span className="truncate text-[11.5px] text-[var(--ink-secondary)]">{user.name}</span>
            <span className="font-mono text-[10.5px] text-[var(--ink-faint)]">uid={user.uid}</span>
            <span className="ml-auto">
              <LevelBadge level={user.level} />
            </span>
          </div>
        </header>

        {announcement && !announcementDismissed && (
          <div className="px-4 pt-4 sm:px-6">
            <div className="flex items-start gap-2.5 rounded-xl border border-amber-400/25 bg-amber-500/[0.08] px-3.5 py-2.5 text-[12.5px] text-amber-100">
              <Megaphone className="mt-[2px] h-3.5 w-3.5 shrink-0" width={14} height={14} />
              <p className="min-w-0 flex-1 whitespace-pre-wrap break-words leading-relaxed">{announcement.text}</p>
              <button
                type="button"
                onClick={() => setAnnouncementDismissed(true)}
                aria-label="关闭公告"
                className="shrink-0 cursor-pointer rounded p-0.5 opacity-70 transition-opacity hover:opacity-100"
              >
                <X className="h-3 w-3" width={12} height={12} />
              </button>
            </div>
          </div>
        )}

        <main className="px-4 pb-14 pt-4 sm:px-6 sm:pt-5">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={activeSection.id}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.18, ease: 'easeOut' }}
            >
              {activeSection.id === 'overview' && (
                <AdminOverview user={user} navigate={navigate} notify={notify} />
              )}
              {activeSection.id === 'feedback' && <AdminFeedbackPage user={user} notify={notify} />}
              {activeSection.id === 'tools' && (
                <AdminToolsPage user={user} notify={notify} onAuthError={(status) => applyAuthStatus(status)} />
              )}
              {activeSection.id === 'sponsors' && <AdminSponsorPage user={user} notify={notify} />}
              {activeSection.id === 'audit' && <AdminAuditPage />}
              {activeSection.id === 'admins' && user.level === 'dev' && <AdminAdminsPage user={user} notify={notify} />}
              {activeSection.id === 'announcement' && <AdminAnnouncementPage user={user} notify={notify} />}
            </motion.div>
          </AnimatePresence>

          <footer className="mt-10 flex flex-col items-center justify-between gap-1.5 border-t border-[var(--border-hairline)] pt-4 text-[11px] text-[var(--ink-faint)] sm:flex-row">
            <span className="inline-flex items-center gap-1.5">
              <ClipboardList className="h-3 w-3" width={12} height={12} />
              7FA4 Chat 管理控制台 · 身份由 7FA4 OJ 提供
            </span>
            <span>所有写操作均记录审计日志</span>
          </footer>
        </main>
      </div>

      <Toasts items={toasts} onDismiss={dismissToast} />
    </div>
  );
}

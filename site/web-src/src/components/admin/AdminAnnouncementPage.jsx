import { useEffect, useState } from 'react';
import { Megaphone, RefreshCw, Save } from 'lucide-react';
import { adminGet, adminPost, errorMessage } from '../../utils/adminApi';
import MemoCard from './MemoCard';
import {
  Badge,
  EmptyState,
  ErrorBanner,
  InfoBanner,
  LoadingBlock,
  PageHeader,
  SectionCard,
  formatDateTime
} from './AdminUI';

const MAX_ANNOUNCEMENT = 5000;

export default function AdminAnnouncementPage({ user, notify }) {
  const isDev = user?.level === 'dev';
  const [announcement, setAnnouncement] = useState(null);
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const load = async () => {
    setLoading(true);
    setError('');
    const r = await adminGet('/announcement');
    if (r.status === 200) {
      setAnnouncement(r.data?.announcement || null);
      setDraft(r.data?.announcement?.text || '');
    } else if (r.status !== 401 && r.status !== 503) {
      setError(errorMessage(r, '公告加载失败'));
    }
    setLoading(false);
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSave = async () => {
    const text = draft.trim();
    if (text.length > MAX_ANNOUNCEMENT) {
      notify?.(`公告内容最多 ${MAX_ANNOUNCEMENT} 个字符`, 'err');
      return;
    }
    setSaving(true);
    const r = await adminPost('/announcement', { text });
    setSaving(false);
    if (r.status === 200) {
      setAnnouncement(r.data?.announcement || { text, updatedAt: new Date().toISOString(), updatedByName: user?.name });
      notify?.(text ? '站点公告已更新' : '站点公告已清空', 'ok');
    } else if (r.status !== 401 && r.status !== 503) {
      notify?.(errorMessage(r, '公告保存失败'), 'err');
    }
  };

  const dirty = (announcement?.text || '') !== draft;
  const overLimit = draft.length > MAX_ANNOUNCEMENT;

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Announcement & Memo"
        title="公告与备忘录"
        description="查看/维护全站公告（仅开发者可编辑），以及只在当前 OJ 账号下可见的个人备忘。"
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

      {error && <ErrorBanner message={error} onRetry={load} />}

      <SectionCard
        title={
          <span className="inline-flex items-center gap-2">
            <Megaphone className="h-3.5 w-3.5 text-cyan-300" width={14} height={14} />
            站点公告
          </span>
        }
        actions={
          announcement?.updatedAt ? (
            <span className="text-[11.5px] text-[var(--ink-faint)]">
              {announcement.updatedByName || '—'} 更新于 {formatDateTime(announcement.updatedAt)}
            </span>
          ) : null
        }
        description={isDev ? '公告会展示在后台顶部，所有管理员可见；只有 dev 可以修改。' : '公告由开发者维护，你可以查看但无法修改。'}
      >
        {loading ? (
          <LoadingBlock label="正在读取公告…" />
        ) : isDev ? (
          <div className="space-y-3">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={6}
              maxLength={MAX_ANNOUNCEMENT + 200}
              placeholder="例如：本周六 02:00-04:00 工具商店将进行维护，期间提交审核可能延迟。"
              className="site-textarea-autosize w-full resize-y rounded-xl border border-[var(--border-strong)] bg-[#060911] px-3.5 py-3 text-[13.5px] leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-faint)] outline-none transition-colors focus:border-indigo-400/80 focus:ring-2 focus:ring-indigo-500/20"
            />
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className={`text-[11.5px] tabular-nums ${overLimit ? 'text-rose-300' : 'text-[var(--ink-faint)]'}`}>
                {draft.length} / {MAX_ANNOUNCEMENT}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setDraft(announcement?.text || '')}
                  disabled={!dirty || saving}
                  className="rounded-full border border-[var(--border-hairline)] px-3.5 py-1.5 text-[12.5px] text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)] disabled:opacity-40 cursor-pointer"
                >
                  还原
                </button>
                <button
                  type="button"
                  onClick={handleSave}
                  disabled={!dirty || saving || overLimit}
                  className="inline-flex items-center gap-1.5 rounded-full bg-indigo-500 px-4 py-1.5 text-[12.5px] font-semibold text-white transition-all hover:brightness-110 disabled:opacity-50 cursor-pointer"
                >
                  <Save className="h-3.5 w-3.5" width={14} height={14} />
                  {saving ? '保存中…' : '保存公告'}
                </button>
              </div>
            </div>
          </div>
        ) : announcement?.text ? (
          <p className="whitespace-pre-wrap break-words text-[14px] leading-[1.75] text-[var(--ink-primary)]">{announcement.text}</p>
        ) : (
          <EmptyState icon={Megaphone} title="暂无站点公告" description="开发者尚未发布公告。" />
        )}
      </SectionCard>

      <SectionCard
        title={
          <span className="inline-flex items-center gap-2">
            个人备忘录
            <Badge tone="violet">仅自己可见</Badge>
          </span>
        }
        description="按 OJ UID 隔离存储，其他管理员无法看到你的备忘内容。支持 900ms 自动保存与 Ctrl+S 手动保存。"
      >
        <MemoCard uid={user?.uid} />
      </SectionCard>

      <InfoBanner tone="cyan">
        <span className="text-[12.5px] leading-relaxed">
          当前身份：<strong className="text-[var(--ink-primary)]">{user?.name}</strong>（UID {user?.uid}，
          {isDev ? '开发者 dev' : '管理员 admin'}）。{isDev ? '你可以维护公告并管理管理员名单。' : '如需发布公告或调整管理员，请联系开发者。'}
        </span>
      </InfoBanner>
    </div>
  );
}

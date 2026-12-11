import { useCallback, useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Crown, Plus, RefreshCw, Shield, ShieldCheck, Trash2, UserPlus } from 'lucide-react';
import { adminDelete, adminGet, adminPost, errorMessage } from '../../utils/adminApi';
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

const DEV_UID = 991;

function displayName(entry) {
  return entry?.name || (entry?.uid === DEV_UID ? '7FA4 官方开发者' : `UID ${entry?.uid}`);
}

function AdminRow({ entry, level, viewer, onRemove, removingUid }) {
  const removable = entry.uid !== DEV_UID;
  const isSelf = viewer?.uid === entry.uid;
  return (
    <li className="flex flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-center gap-3">
        <span
          className={[
            'grid h-9 w-9 shrink-0 place-items-center rounded-full border text-[12px] font-semibold',
            level === 'dev'
              ? 'border-rose-400/35 bg-rose-500/12 text-rose-300'
              : 'border-indigo-400/35 bg-indigo-500/12 text-indigo-300'
          ].join(' ')}
        >
          {String(entry.uid).slice(0, 2)}
        </span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-[13.5px] font-medium text-[var(--ink-primary)]">{displayName(entry)}</span>
            <span className="font-mono text-[11.5px] text-[var(--ink-muted)]">uid={entry.uid}</span>
            {isSelf && <Badge tone="cyan">我</Badge>}
            {entry.uid === DEV_UID && (
              <Badge tone="amber" className="inline-flex items-center gap-1">
                <Crown className="h-2.5 w-2.5" width={10} height={10} />
                内置
              </Badge>
            )}
          </div>
          <div className="mt-0.5 text-[11.5px] text-[var(--ink-faint)]">
            加入时间 {entry.addedAt ? formatDateTime(entry.addedAt) : '—'}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2 sm:shrink-0">
        <Badge tone={level === 'dev' ? 'rose' : 'indigo'}>{level === 'dev' ? '开发者 dev' : '管理员 admin'}</Badge>
        <button
          type="button"
          onClick={() => onRemove(entry)}
          disabled={!removable || removingUid === entry.uid}
          title={removable ? `移除 ${displayName(entry)}` : '内置开发者 991 不可移除'}
          className={[
            'inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] font-medium transition-colors',
            removable
              ? 'border-rose-400/35 bg-rose-500/12 text-rose-300 hover:bg-rose-500/22 cursor-pointer'
              : 'cursor-not-allowed border-[var(--border-hairline)] bg-white/[0.02] text-[var(--ink-faint)]'
          ].join(' ')}
        >
          <Trash2 className="h-3 w-3" width={12} height={12} />
          {removingUid === entry.uid ? '移除中…' : removable ? '移除' : '不可移除'}
        </button>
      </div>
    </li>
  );
}

export default function AdminAdminsPage({ user, notify }) {
  const [groups, setGroups] = useState({ dev: [], admin: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [uidInput, setUidInput] = useState('');
  const [levelInput, setLevelInput] = useState('admin');
  const [nameInput, setNameInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [removingUid, setRemovingUid] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    const r = await adminGet('/admins');
    if (r.status === 200) {
      setGroups({
        dev: Array.isArray(r.data?.dev) ? r.data.dev : [],
        admin: Array.isArray(r.data?.admin) ? r.data.admin : []
      });
    } else if (r.status !== 401 && r.status !== 503) {
      setError(errorMessage(r, '管理员名单加载失败'));
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleAdd = async (e) => {
    e.preventDefault();
    const uid = Number(uidInput.trim());
    if (!Number.isInteger(uid) || uid <= 0) {
      notify?.('请输入有效的 OJ 数字 UID', 'err');
      return;
    }
    setSubmitting(true);
    const r = await adminPost('/admins', { uid, level: levelInput, name: nameInput.trim() || undefined });
    setSubmitting(false);
    if (r.status === 200 || r.status === 201) {
      notify?.(`已将 UID ${uid} 设为${levelInput === 'dev' ? '开发者 dev' : '管理员 admin'}`, 'ok');
      setUidInput('');
      setNameInput('');
      load();
    } else if (r.status !== 401 && r.status !== 503) {
      notify?.(errorMessage(r, '添加失败'), 'err');
    }
  };

  const handleRemove = async (entry) => {
    if (entry.uid === DEV_UID) {
      notify?.('内置开发者 991 不可移除', 'err');
      return;
    }
    if (!window.confirm(`确认移除 ${displayName(entry)}（uid=${entry.uid}）的后台权限？该用户下次请求将失去访问权限。`)) return;
    setRemovingUid(entry.uid);
    const r = await adminDelete(`/admins/${entry.uid}`);
    setRemovingUid(0);
    if (r.status === 200) {
      notify?.(`已移除 UID ${entry.uid}`, 'ok');
      load();
    } else if (r.status !== 401 && r.status !== 503) {
      notify?.(errorMessage(r, '移除失败'), 'err');
    }
  };

  const total = groups.dev.length + groups.admin.length;

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Administrators"
        title="管理员管理"
        description={`当前后台共 ${total} 个账号：${groups.dev.length} 位开发者（dev，拥有全部权限，含管理员管理）与 ${groups.admin.length} 位管理员（admin，仅后台业务功能）。`}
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

      <InfoBanner tone="violet">
        <div className="space-y-1.5">
          <p className="font-medium text-[var(--ink-primary)]">权限说明</p>
          <ul className="list-disc space-y-1 pl-4 text-[12.5px] leading-relaxed">
            <li>
              <strong className="text-rose-300">dev（开发者）</strong>：可访问后台全部功能，并可增删管理员名单；
            </li>
            <li>
              <strong className="text-indigo-300">admin（管理员）</strong>：可处理反馈、审核工具、查看审计日志与公告，但不能进入本页，也不能修改管理员名单；
            </li>
            <li>
              被添加者使用自己的 7FA4 OJ 登录态访问 <code className="font-mono text-[11.5px]">/admin</code> 即生效，无需重新登录后台；
            </li>
            <li>
              内置开发者 <code className="font-mono text-[11.5px]">991</code> 永远不可被移除，代码与数据读取时会自动自愈。
            </li>
          </ul>
        </div>
      </InfoBanner>

      <SectionCard
        title={
          <span className="inline-flex items-center gap-2">
            <UserPlus className="h-3.5 w-3.5 text-cyan-300" width={14} height={14} />
            添加 / 调整管理员
          </span>
        }
        description="输入目标用户的 7FA4 OJ 数字 UID，选择授予的级别。已存在的 UID 会被改级。"
      >
        <form onSubmit={handleAdd} className="flex flex-col gap-3 lg:flex-row lg:items-end">
          <label className="flex min-w-0 flex-col gap-1.5 text-[12.5px] text-[var(--ink-muted)] lg:flex-1">
            <span>OJ UID</span>
            <input
              type="text"
              inputMode="numeric"
              value={uidInput}
              onChange={(e) => setUidInput(e.target.value.replace(/[^\d]/g, ''))}
              placeholder="例如 1、991 或任意 OJ 数字 UID"
              className="w-full rounded-lg border border-[var(--border-strong)] bg-[#060911] px-3 py-2 text-[13px] text-[var(--ink-primary)] placeholder:text-[var(--ink-faint)] outline-none transition-colors focus:border-indigo-400/80"
            />
          </label>

          <label className="flex min-w-0 flex-col gap-1.5 text-[12.5px] text-[var(--ink-muted)] lg:w-[180px]">
            <span>昵称备注（可选）</span>
            <input
              type="text"
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              placeholder="便于识别，留空则显示 UID"
              className="w-full rounded-lg border border-[var(--border-strong)] bg-[#060911] px-3 py-2 text-[13px] text-[var(--ink-primary)] placeholder:text-[var(--ink-faint)] outline-none transition-colors focus:border-indigo-400/80"
            />
          </label>

          <label className="flex min-w-0 flex-col gap-1.5 text-[12.5px] text-[var(--ink-muted)] lg:w-[170px]">
            <span>级别</span>
            <select
              value={levelInput}
              onChange={(e) => setLevelInput(e.target.value)}
              className="w-full rounded-lg border border-[var(--border-strong)] bg-[#060911] px-3 py-2 text-[13px] text-[var(--ink-primary)] outline-none transition-colors focus:border-indigo-400/80"
            >
              <option value="admin">管理员 admin</option>
              <option value="dev">开发者 dev</option>
            </select>
          </label>

          <button
            type="submit"
            disabled={submitting || !uidInput.trim()}
            className="inline-flex items-center justify-center gap-1.5 rounded-full bg-indigo-500 px-4 py-2 text-[13px] font-semibold text-white transition-all hover:brightness-110 disabled:opacity-50 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" width={14} height={14} />
            {submitting ? '提交中…' : '保存'}
          </button>
        </form>
      </SectionCard>

      {error && <ErrorBanner message={error} onRetry={load} />}

      {loading && total === 0 ? (
        <LoadingBlock label="正在读取管理员名单…" />
      ) : total === 0 ? (
        <EmptyState icon={ShieldCheck} title="管理员名单为空" description="正常情况下至少应包含内置开发者 991 与初始管理员 1。" />
      ) : (
        <div className="grid gap-5 xl:grid-cols-2">
          <SectionCard
            title={
              <span className="inline-flex items-center gap-2">
                <Crown className="h-3.5 w-3.5 text-rose-300" width={14} height={14} />
                开发者 dev
              </span>
            }
            description="最高权限，可管理全部后台功能与其他管理员"
            bodyClassName="p-0"
          >
            <ul className="divide-y divide-[var(--border-hairline)]/70">
              {groups.dev.length === 0 ? (
                <li className="px-4 py-6 text-center text-[12.5px] text-[var(--ink-muted)]">暂无开发者（数据自愈后至少包含 991）</li>
              ) : (
                groups.dev.map((entry) => (
                  <AdminRow
                    key={`dev-${entry.uid}`}
                    entry={entry}
                    level="dev"
                    viewer={user}
                    onRemove={handleRemove}
                    removingUid={removingUid}
                  />
                ))
              )}
            </ul>
          </SectionCard>

          <SectionCard
            title={
              <span className="inline-flex items-center gap-2">
                <Shield className="h-3.5 w-3.5 text-indigo-300" width={14} height={14} />
                管理员 admin
              </span>
            }
            description="仅后台业务功能，无法进入本页或修改名单"
            bodyClassName="p-0"
          >
            <ul className="divide-y divide-[var(--border-hairline)]/70">
              {groups.admin.length === 0 ? (
                <li className="px-4 py-6 text-center text-[12.5px] text-[var(--ink-muted)]">暂无管理员</li>
              ) : (
                groups.admin.map((entry) => (
                  <AdminRow
                    key={`admin-${entry.uid}`}
                    entry={entry}
                    level="admin"
                    viewer={user}
                    onRemove={handleRemove}
                    removingUid={removingUid}
                  />
                ))
              )}
            </ul>
          </SectionCard>
        </div>
      )}
    </div>
  );
}

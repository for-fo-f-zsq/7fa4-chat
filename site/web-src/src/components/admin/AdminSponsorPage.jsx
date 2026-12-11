import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Heart,
  ImagePlus,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  Upload
} from 'lucide-react';
import { sitePath } from '../../utils/siteBase';
import { adminDelete, adminGet, adminPost, adminPut, errorMessage } from '../../utils/adminApi';
import {
  Badge,
  EmptyState,
  ErrorBanner,
  InfoBanner,
  LoadingBlock,
  PageHeader,
  SectionCard
} from './AdminUI';

const MAX_QR_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 200;

function emptyRow() {
  return { name: '', amount: '', date: '' };
}

/** 把接口返回的赞助条目转成表单行。 */
function toRows(list) {
  return (list || []).map((it) => ({
    name: typeof it?.name === 'string' ? it.name : '',
    amount: typeof it?.amount === 'string' ? it.amount : String(it?.amount ?? ''),
    date: typeof it?.date === 'string' ? it.date : ''
  }));
}

function rowHasContent(row) {
  return !!(row.name.trim() || row.amount.trim() || row.date);
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export default function AdminSponsorPage({ user, notify }) {
  const [rows, setRows] = useState([]);
  const [savedRows, setSavedRows] = useState([]);
  const [updatedAt, setUpdatedAt] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState('');

  const [qrMeta, setQrMeta] = useState(null);
  const [qrVersion, setQrVersion] = useState(0);
  const [qrBusy, setQrBusy] = useState(false);
  const [qrError, setQrError] = useState('');
  const [confirmDeleteQr, setConfirmDeleteQr] = useState(false);
  const fileInputRef = useRef(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const [sponsorRes, qrRes] = await Promise.all([adminGet('/sponsors'), adminGet('/donate-qr')]);
      if (sponsorRes.status === 200 && sponsorRes.data?.success) {
        const nextRows = toRows(sponsorRes.data.list);
        setRows(nextRows);
        setSavedRows(nextRows);
        setUpdatedAt(sponsorRes.data.updatedAt || null);
      } else if (sponsorRes.status !== 401 && sponsorRes.status !== 503) {
        setLoadError(errorMessage(sponsorRes, '读取赞助名单失败'));
      }
      if (qrRes.status === 200 && qrRes.data?.success) {
        setQrMeta(qrRes.data);
      } else if (qrRes.status !== 401 && qrRes.status !== 503) {
        setQrError(errorMessage(qrRes, '读取赞赏码信息失败'));
      }
    } catch (e) {
      setLoadError(e.message || '加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const dirty = useMemo(() => JSON.stringify(rows) !== JSON.stringify(savedRows), [rows, savedRows]);

  const invalidIndexes = useMemo(() => {
    const bad = new Set();
    rows.forEach((row, i) => {
      if (!rowHasContent(row)) return;
      if (!row.name.trim() || !row.amount.trim()) bad.add(i);
    });
    return bad;
  }, [rows]);

  const updateRow = (index, patch) => {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const moveRow = (index, delta) => {
    setRows((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = prev.slice();
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const removeRow = (index) => {
    setRows((prev) => prev.filter((_, i) => i !== index));
  };

  const addRow = () => {
    setRows((prev) => (prev.length >= MAX_ROWS ? prev : [...prev, emptyRow()]));
  };

  const save = async () => {
    if (invalidIndexes.size > 0) {
      notify('请补全赞助者名字与金额', 'err');
      return;
    }
    const list = rows
      .filter((row) => rowHasContent(row))
      .map((row) => ({
        name: row.name.trim(),
        amount: row.amount.trim(),
        ...(row.date ? { date: row.date } : {})
      }));
    setSaving(true);
    try {
      const res = await adminPut('/sponsors', { list });
      if (res.status === 200 && res.data?.success) {
        const nextRows = toRows(res.data.list);
        setRows(nextRows);
        setSavedRows(nextRows);
        setUpdatedAt(res.data.updatedAt || null);
        notify(`赞助名单已保存（${nextRows.length} 条）`, 'ok');
      } else {
        notify(errorMessage(res, '保存赞助名单失败'), 'err');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleFile = async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    setQrError('');
    if (!['image/png', 'image/jpeg'].includes(file.type)) {
      notify('赞赏码只支持 PNG 或 JPEG 图片', 'err');
      return;
    }
    if (file.size > MAX_QR_BYTES) {
      notify('赞赏码图片不能超过 2MB', 'err');
      return;
    }
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
      reader.readAsDataURL(file);
    }).catch((e) => {
      notify(e.message || '读取图片失败', 'err');
      return '';
    });
    if (!dataUrl) return;
    setQrBusy(true);
    try {
      const res = await adminPost('/donate-qr', { data: dataUrl });
      if (res.status === 200 && res.data?.success) {
        setQrMeta(res.data);
        setQrVersion((v) => v + 1);
        setConfirmDeleteQr(false);
        notify('赞赏码已更新', 'ok');
      } else {
        notify(errorMessage(res, '上传赞赏码失败'), 'err');
      }
    } finally {
      setQrBusy(false);
    }
  };

  const removeQr = async () => {
    setQrBusy(true);
    try {
      const res = await adminDelete('/donate-qr');
      if (res.status === 200 && res.data?.success) {
        setQrMeta({ exists: false });
        setQrVersion((v) => v + 1);
        setConfirmDeleteQr(false);
        notify('赞赏码已删除', 'ok');
      } else {
        notify(errorMessage(res, '删除赞赏码失败'), 'err');
      }
    } finally {
      setQrBusy(false);
    }
  };

  const qrSrc = sitePath('api/donate-qr') + `?v=${qrVersion}`;

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="站点内容"
        title="赞助与赞赏"
        description="维护「关于 → 赞助」页的赞助名单与赞赏码，客户端与网页端通过站点公开接口读取。"
        actions={
          <>
            <button
              type="button"
              onClick={load}
              disabled={loading}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-white/[0.03] px-3 py-2 text-[12.5px] text-[var(--ink-secondary)] transition-colors hover:bg-white/[0.07] disabled:cursor-not-allowed disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} width={14} height={14} />
              刷新
            </button>
            <button
              type="button"
              onClick={save}
              disabled={saving || loading || !dirty}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-indigo-400/40 bg-indigo-500/20 px-3 py-2 text-[12.5px] font-medium text-indigo-100 transition-colors hover:bg-indigo-500/30 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" width={14} height={14} />
              ) : (
                <Upload className="h-3.5 w-3.5" width={14} height={14} />
              )}
              {saving ? '保存中…' : '保存名单'}
            </button>
          </>
        }
      />

      {loadError && <ErrorBanner message={loadError} onRetry={load} />}

      <SectionCard
        title="赞助名单"
        description="按列表顺序展示；金额可直接写数字（自动补 ￥）或自定义展示文本。"
        actions={
          <div className="flex items-center gap-2">
            {dirty && <Badge tone="amber">有未保存修改</Badge>}
            <span className="text-[11.5px] text-[var(--ink-faint)]">共 {rows.length} 条</span>
            <button
              type="button"
              onClick={addRow}
              disabled={loading || rows.length >= MAX_ROWS}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-white/[0.04] px-2.5 py-1.5 text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" width={14} height={14} />
              添加
            </button>
          </div>
        }
      >
        {loading ? (
          <LoadingBlock label="正在读取赞助名单…" />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={Heart}
            title="暂无赞助记录"
            description="点击右上角「添加」录入第一条赞助，保存后客户端立即可读。"
            action={
              <button
                type="button"
                onClick={addRow}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-indigo-400/40 bg-indigo-500/20 px-3 py-2 text-[12.5px] text-indigo-100 hover:bg-indigo-500/30"
              >
                <Plus className="h-4 w-4" width={16} height={16} />
                添加赞助记录
              </button>
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[620px] border-separate border-spacing-y-1.5 text-left text-[12.5px]">
              <thead>
                <tr className="text-[11px] uppercase tracking-wide text-[var(--ink-faint)]">
                  <th className="w-10 px-2 pb-1 font-normal">#</th>
                  <th className="px-2 pb-1 font-normal">名字</th>
                  <th className="w-36 px-2 pb-1 font-normal">金额</th>
                  <th className="w-40 px-2 pb-1 font-normal">日期（可选）</th>
                  <th className="w-28 px-2 pb-1 text-right font-normal">操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => {
                  const invalid = invalidIndexes.has(index);
                  return (
                    <tr key={index} className="align-middle">
                      <td className="px-2 py-1 text-[var(--ink-faint)]">{index + 1}</td>
                      <td className="px-2 py-1">
                        <input
                          value={row.name}
                          onChange={(e) => updateRow(index, { name: e.target.value })}
                          placeholder="如：@President"
                          maxLength={60}
                          className={`site-field w-full rounded-lg border px-2.5 py-1.5 text-[12.5px] ${
                            invalid
                              ? 'border-rose-500/50'
                              : 'border-[var(--border-hairline)] focus:border-indigo-400/60'
                          }`}
                        />
                      </td>
                      <td className="px-2 py-1">
                        <input
                          value={row.amount}
                          onChange={(e) => updateRow(index, { amount: e.target.value })}
                          placeholder="如：￥50"
                          maxLength={32}
                          className={`site-field w-full rounded-lg border px-2.5 py-1.5 text-[12.5px] ${
                            invalid
                              ? 'border-rose-500/50'
                              : 'border-[var(--border-hairline)] focus:border-indigo-400/60'
                          }`}
                        />
                      </td>
                      <td className="px-2 py-1">
                        <input
                          type="date"
                          value={row.date}
                          onChange={(e) => updateRow(index, { date: e.target.value })}
                          className="site-field w-full rounded-lg border border-[var(--border-hairline)] px-2.5 py-1.5 text-[12.5px] focus:border-indigo-400/60"
                        />
                      </td>
                      <td className="px-2 py-1">
                        <div className="flex items-center justify-end gap-1">
                          <button
                            type="button"
                            onClick={() => moveRow(index, -1)}
                            disabled={index === 0}
                            aria-label="上移"
                            className="cursor-pointer rounded-md p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-white/[0.06] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-30"
                          >
                            <ArrowUp className="h-3.5 w-3.5" width={14} height={14} />
                          </button>
                          <button
                            type="button"
                            onClick={() => moveRow(index, 1)}
                            disabled={index === rows.length - 1}
                            aria-label="下移"
                            className="cursor-pointer rounded-md p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-white/[0.06] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-30"
                          >
                            <ArrowDown className="h-3.5 w-3.5" width={14} height={14} />
                          </button>
                          <button
                            type="button"
                            onClick={() => removeRow(index)}
                            aria-label="删除该条"
                            className="cursor-pointer rounded-md p-1.5 text-rose-300/80 transition-colors hover:bg-rose-500/15 hover:text-rose-200"
                          >
                            <Trash2 className="h-3.5 w-3.5" width={14} height={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="mt-2 text-[11.5px] text-[var(--ink-faint)]">
              修改后需点击右上角「保存名单」才会生效；公开接口只返回名字与金额。
              {updatedAt ? ` 上次保存：${new Date(updatedAt).toLocaleString('zh-CN')}` : ''}
            </p>
          </div>
        )}
      </SectionCard>

      <SectionCard
        title="赞赏码"
        description="支持 PNG / JPEG，大小不超过 2MB；上传后立即替换客户端展示的赞赏码。"
      >
        {qrError && <ErrorBanner message={qrError} onRetry={load} />}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
          <div className="relative flex h-44 w-44 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-black/30">
            {qrMeta?.exists ? (
              <img
                key={qrVersion}
                src={qrSrc}
                alt="当前赞赏码"
                className="h-full w-full object-contain"
              />
            ) : (
              <div className="flex flex-col items-center gap-2 px-3 text-center text-[12px] text-[var(--ink-faint)]">
                <ImagePlus className="h-7 w-7" width={28} height={28} />
                暂无赞赏码
              </div>
            )}
            {qrBusy && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/50">
                <Loader2 className="h-5 w-5 animate-spin text-indigo-200" width={20} height={20} />
              </div>
            )}
          </div>

          <div className="min-w-0 flex-1 space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--ink-muted)]">
              {qrMeta?.exists ? (
                <>
                  <Badge tone="emerald">{qrMeta.type === 'png' ? 'PNG' : 'JPEG'}</Badge>
                  <span>{formatBytes(qrMeta.size)}</span>
                  <span className="text-[var(--ink-faint)]">
                    {qrMeta.source === 'repo' ? '当前为仓库内置默认图（未上传过）' : '来源：站点数据目录'}
                  </span>
                  {qrMeta.updatedAt && (
                    <span className="text-[var(--ink-faint)]">
                      更新于 {new Date(qrMeta.updatedAt).toLocaleString('zh-CN')}
                    </span>
                  )}
                </>
              ) : (
                <span>未上传：客户端请求 /api/donate-qr 会收到 404。</span>
              )}
            </div>
            {qrMeta?.relativePath && (
              <p className="break-all text-[11.5px] text-[var(--ink-faint)]">落盘路径：{qrMeta.relativePath}</p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={qrBusy}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-indigo-400/40 bg-indigo-500/20 px-3 py-2 text-[12.5px] font-medium text-indigo-100 transition-colors hover:bg-indigo-500/30 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {qrBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" width={14} height={14} />
                ) : (
                  <Upload className="h-3.5 w-3.5" width={14} height={14} />
                )}
                {qrMeta?.exists ? '重新上传' : '上传赞赏码'}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg"
                className="hidden"
                onChange={handleFile}
              />

              {confirmDeleteQr ? (
                <span className="inline-flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={removeQr}
                    disabled={qrBusy}
                    className="cursor-pointer rounded-lg border border-rose-400/40 bg-rose-500/20 px-3 py-2 text-[12.5px] text-rose-100 hover:bg-rose-500/30 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    确认删除
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteQr(false)}
                    className="cursor-pointer rounded-lg border border-[var(--border-hairline)] px-3 py-2 text-[12.5px] text-[var(--ink-secondary)] hover:bg-white/[0.06]"
                  >
                    取消
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDeleteQr(true)}
                  disabled={qrBusy || !qrMeta?.exists}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-[12.5px] text-rose-200 transition-colors hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Trash2 className="h-3.5 w-3.5" width={14} height={14} />
                  删除赞赏码
                </button>
              )}
            </div>
            <p className="text-[11.5px] leading-relaxed text-[var(--ink-faint)]">
              删除后公开接口返回 404，且不会回退到仓库内置旧图；上传新图后自动恢复。
            </p>
          </div>
        </div>
      </SectionCard>

      <InfoBanner tone="cyan">
        客户端/网页端读取：<code className="rounded bg-black/30 px-1 py-0.5">GET /api/sponsors</code> 与{' '}
        <code className="rounded bg-black/30 px-1 py-0.5">GET /api/donate-qr</code>。线上经 Caddy 挂载在{' '}
        <code className="rounded bg-black/30 px-1 py-0.5">/7fa4-chat/</code> 前缀下，外部地址为{' '}
        <code className="break-all rounded bg-black/30 px-1 py-0.5">
          https://jx.7fa4.cn:8888/7fa4-chat/api/sponsors
        </code>
        ；两个接口均为公开只读，无需登录。
      </InfoBanner>

      <p className="text-[11.5px] text-[var(--ink-faint)]">
        当前操作身份：{user?.name || '管理员'}（UID {user?.uid}，{user?.level}）；赞助名单与赞赏码的每次变更都会写入审计日志。
      </p>
    </div>
  );
}

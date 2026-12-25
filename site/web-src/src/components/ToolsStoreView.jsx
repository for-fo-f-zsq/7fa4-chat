import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  FileCode2,
  Globe,
  HardDrive,
  Loader2,
  Package,
  RefreshCw,
  Search,
  Shield,
  Sparkles,
  Tag,
  X
} from 'lucide-react';
import { handlePointerSpotlight } from '../utils/format';
import { sitePath } from '../utils/siteBase';

const CATEGORY_LABELS = {
  all: '全部',
  efficiency: '效率工具',
  algorithm: '算法与图论',
  math: '数学与计算',
  media: '图片与媒体',
  utility: '实用工具',
  editor: '编辑与创作',
  productivity: '效率工具',
  visual: '绘图与可视化',
  other: '其他'
};

const PERMISSION_LABELS = {
  files: '文件读写',
  clipboard: '剪贴板访问',
  notifications: '系统通知',
  links: '打开外部链接',
  users: '只读用户名单',
  'chat.share': '分享到聊天',
  timerFloat: '计时器悬浮窗',
  actions: '工具互调'
};

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let val = n / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 10 ? 1 : 2)} ${units[idx]}`;
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export default function ToolsStoreView({ reducedMotion = false }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [sort, setSort] = useState('recommended');

  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const loadCatalog = async () => {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams();
      if (query.trim()) params.set('q', query.trim());
      if (category !== 'all') params.set('category', category);
      if (sort) params.set('sort', sort);
      const res = await fetch(sitePath(`api/tools/catalog?${params.toString()}`), {
        headers: { Accept: 'application/json' }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.message || `HTTP ${res.status}`);
      setItems(Array.isArray(data.items) ? data.items : []);
    } catch (e) {
      setError(e.message || '加载工具目录失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadCatalog();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, sort]);

  useEffect(() => {
    const t = setTimeout(() => {
      loadCatalog();
    }, 220);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const categories = useMemo(() => {
    const set = new Set(['all']);
    for (const it of items) {
      if (it.category) set.add(String(it.category).toLowerCase());
    }
    return Array.from(set);
  }, [items]);

  const openDetail = async (id) => {
    setSelectedId(id);
    setDetail(null);
    setDetailLoading(true);
    try {
      const res = await fetch(sitePath(`api/tools/${encodeURIComponent(id)}`), {
        headers: { Accept: 'application/json' }
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok && data.tool) {
        setDetail(data.tool);
      } else {
        setDetail(items.find((x) => x.id === id) || null);
      }
    } catch {
      setDetail(items.find((x) => x.id === id) || null);
    } finally {
      setDetailLoading(false);
    }
  };

  return (
    <section className="max-w-[1140px] mx-auto px-4 sm:px-6 pt-28 pb-20">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 mb-8">
        <div className="space-y-2">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-[11.5px] font-mono border border-cyan-400/30 bg-cyan-400/10 text-cyan-300">
            <Sparkles className="w-3.5 h-3.5" />
            TOOL PROTOCOL V2 · OFFICIAL STORE
          </div>
          <h1 className="text-[28px] sm:text-[36px] font-bold tracking-tight text-[var(--ink-primary)]">
            7FA4 官方工具商店
          </h1>
          <p className="text-[14.5px] text-[var(--ink-muted)] max-w-[680px]">
            浏览基于 Tool Protocol v2（单一 manifest.json）的独立工具插件。所有工具均运行于隔离沙箱并声明权限、联网边界与 SHA-256 校验清单，支持在 7FA4 Chat 桌面端一键安装与更新。
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={loadCatalog}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-[13px] font-medium border border-[var(--border-hairline)] bg-white/5 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:border-[var(--border-strong)] transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新目录
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 mb-7 p-4 rounded-2xl border border-[var(--border-hairline)] bg-[#0b0e17]/70 backdrop-blur-xl">
        <div className="flex flex-wrap items-center gap-1.5">
          {categories.map((cat) => {
            const active = category === cat;
            return (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={[
                  'px-3.5 py-1.5 rounded-full text-[12.5px] font-medium transition-colors cursor-pointer',
                  active
                    ? 'bg-white text-[#050811]'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-white/8'
                ].join(' ')}
              >
                {CATEGORY_LABELS[cat] || cat}
              </button>
            );
          })}
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
          <div className="relative">
            <Search className="w-4 h-4 text-[var(--ink-muted)] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索工具名、ID 或作者…"
              className="w-full sm:w-[240px] rounded-full border border-[var(--border-strong)] bg-[#060911]/85 pl-9 pr-4 py-1.5 text-[13.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-faint)] outline-none focus:border-cyan-400/70"
            />
          </div>

          <select
            value={sort}
            onChange={(e) => setSort(e.target.value)}
            aria-label="排序方式"
            className="rounded-full border border-[var(--border-strong)] bg-[#060911]/85 px-3.5 py-1.5 text-[13px] text-[var(--ink-primary)] outline-none focus:border-cyan-400/70 cursor-pointer"
          >
            <option value="recommended">综合推荐</option>
            <option value="downloads">下载最多</option>
            <option value="updated">最近更新</option>
          </select>
        </div>
      </div>

      {/* Content */}
      {loading && items.length === 0 ? (
        <div className="py-24 flex flex-col items-center justify-center gap-3 text-[var(--ink-muted)]">
          <Loader2 className="w-6 h-6 animate-spin text-cyan-400" />
          <span className="text-[13.5px] font-mono">正在加载工具目录…</span>
        </div>
      ) : error ? (
        <div className="py-16 px-6 rounded-3xl border border-rose-500/30 bg-rose-500/10 text-center space-y-3">
          <AlertCircle className="w-7 h-7 text-rose-400 mx-auto" />
          <p className="text-[14px] text-rose-200">{error}</p>
          <button
            type="button"
            onClick={loadCatalog}
            className="px-4 py-1.5 rounded-full text-[13px] font-medium bg-white/10 text-white hover:bg-white/15 cursor-pointer"
          >
            重试
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="py-20 rounded-3xl border border-[var(--border-hairline)] bg-[#0b0e17]/50 text-center space-y-2">
          <Package className="w-8 h-8 text-[var(--ink-muted)] mx-auto opacity-70" />
          <p className="text-[15px] font-medium text-[var(--ink-secondary)]">暂无匹配的工具</p>
          <p className="text-[13px] text-[var(--ink-muted)]">尝试更换搜索关键词或切换分类</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {items.map((tool) => (
            <motion.article
              key={tool.id}
              initial={reducedMotion ? false : { opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              onPointerMove={handlePointerSpotlight}
              onClick={() => openDetail(tool.id)}
              className="spotlight-card group rounded-2xl border border-[var(--border-hairline)] hover:border-[var(--border-strong)] bg-[#0b0e17]/75 p-5 flex flex-col justify-between gap-4 cursor-pointer transition-colors"
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-11 h-11 rounded-xl border border-white/12 bg-gradient-to-br from-indigo-500/20 to-cyan-500/15 grid place-items-center shrink-0 overflow-hidden">
                      {tool.iconUrl ? (
                        <img src={sitePath(tool.iconUrl)} alt="" className="w-7 h-7 object-contain" />
                      ) : (
                        <Package className="w-5 h-5 text-cyan-300" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <h2 className="text-[16px] font-semibold text-[var(--ink-primary)] truncate group-hover:text-cyan-300 transition-colors">
                          {tool.name}
                        </h2>
                        {tool.isOfficial && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10.5px] font-medium bg-cyan-400/15 text-cyan-300 border border-cyan-400/30 shrink-0">
                            <CheckCircle2 className="w-2.5 h-2.5" />
                            官方
                          </span>
                        )}
                      </div>
                      <p className="text-[12px] font-mono text-[var(--ink-muted)] truncate">
                        {tool.id} · v{tool.version}
                      </p>
                    </div>
                  </div>
                </div>

                <p className="text-[13.5px] text-[var(--ink-secondary)] line-clamp-2 leading-relaxed">
                  {tool.summary || tool.description || '暂无简介'}
                </p>
              </div>

              <div className="pt-3 border-t border-white/8 flex items-center justify-between text-[12px] text-[var(--ink-muted)]">
                <span className="truncate max-w-[140px]">
                  {tool.authorName || `UID ${tool.author}`}
                </span>
                <div className="flex items-center gap-3 shrink-0 font-mono">
                  <span className="inline-flex items-center gap-1">
                    <Download className="w-3 h-3" />
                    {tool.downloads ?? 0}
                  </span>
                  <span>{formatBytes(tool.size)}</span>
                </div>
              </div>
            </motion.article>
          ))}
        </div>
      )}

      {/* Detail Modal */}
      <AnimatePresence>
        {selectedId && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setSelectedId('')}
            className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          >
            <motion.div
              initial={reducedMotion ? false : { opacity: 0, scale: 0.96, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 10 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-[680px] max-h-[86vh] overflow-y-auto rounded-3xl border border-[var(--border-strong)] bg-[#0b0e17] p-6 sm:p-7 shadow-2xl space-y-5"
            >
              {detailLoading || !detail ? (
                <div className="py-16 flex flex-col items-center gap-3 text-[var(--ink-muted)]">
                  <Loader2 className="w-6 h-6 animate-spin text-cyan-400" />
                  <span className="text-[13px]">正在读取工具详情…</span>
                </div>
              ) : (
                <>
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex items-center gap-3.5 min-w-0">
                      <div className="w-14 h-14 rounded-2xl border border-white/12 bg-gradient-to-br from-indigo-500/20 to-cyan-500/15 grid place-items-center shrink-0 overflow-hidden">
                        {detail.iconUrl ? (
                          <img src={sitePath(detail.iconUrl)} alt="" className="w-9 h-9 object-contain" />
                        ) : (
                          <Package className="w-7 h-7 text-cyan-300" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-[22px] font-bold text-[var(--ink-primary)]">{detail.name}</h2>
                          {detail.isOfficial && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-cyan-400/15 text-cyan-300 border border-cyan-400/30">
                              <CheckCircle2 className="w-3 h-3" />
                              官方工具
                            </span>
                          )}
                        </div>
                        <p className="text-[12.5px] font-mono text-[var(--ink-muted)] mt-0.5">
                          ID: {detail.id} · v{detail.version} · 作者: {detail.authorName} (UID {detail.author})
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => setSelectedId('')}
                      aria-label="关闭"
                      className="p-2 rounded-full text-[var(--ink-muted)] hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  {/* Meta Grid */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                    <div className="p-3 rounded-xl border border-white/8 bg-white/[0.02]">
                      <div className="text-[11px] text-[var(--ink-muted)] flex items-center gap-1">
                        <Download className="w-3 h-3" /> 下载量
                      </div>
                      <div className="text-[15px] font-mono font-semibold text-[var(--ink-primary)] mt-0.5">
                        {detail.downloads ?? 0}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl border border-white/8 bg-white/[0.02]">
                      <div className="text-[11px] text-[var(--ink-muted)] flex items-center gap-1">
                        <HardDrive className="w-3 h-3" /> 包体积
                      </div>
                      <div className="text-[15px] font-mono font-semibold text-[var(--ink-primary)] mt-0.5">
                        {formatBytes(detail.size)}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl border border-white/8 bg-white/[0.02]">
                      <div className="text-[11px] text-[var(--ink-muted)] flex items-center gap-1">
                        <Tag className="w-3 h-3" /> 分类
                      </div>
                      <div className="text-[14px] font-medium text-[var(--ink-primary)] mt-0.5">
                        {CATEGORY_LABELS[detail.category] || detail.category}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl border border-white/8 bg-white/[0.02]">
                      <div className="text-[11px] text-[var(--ink-muted)]">更新日期</div>
                      <div className="text-[14px] font-mono text-[var(--ink-primary)] mt-0.5">
                        {formatDate(detail.updatedAt)}
                      </div>
                    </div>
                  </div>

                  {/* Description */}
                  <div className="space-y-1.5">
                    <h3 className="text-[13px] font-semibold text-[var(--ink-secondary)]">工具介绍</h3>
                    <p className="text-[14px] text-[var(--ink-primary)] leading-relaxed whitespace-pre-wrap">
                      {detail.description || detail.summary || '暂无详细说明'}
                    </p>
                  </div>

                  {/* Permissions & Network */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="p-3.5 rounded-2xl border border-white/10 bg-white/[0.02] space-y-2">
                      <div className="text-[12.5px] font-semibold text-[var(--ink-secondary)] flex items-center gap-1.5">
                        <Shield className="w-3.5 h-3.5 text-indigo-400" />
                        所需权限
                      </div>
                      {detail.permissions && detail.permissions.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {detail.permissions.map((p) => (
                            <span
                              key={p}
                              className="px-2 py-0.5 rounded-md text-[11.5px] bg-indigo-500/15 text-indigo-200 border border-indigo-400/25"
                            >
                              {PERMISSION_LABELS[p] || p}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <p className="text-[12.5px] text-[var(--ink-muted)]">仅使用基础核心能力（无需额外权限）</p>
                      )}
                    </div>

                    <div className="p-3.5 rounded-2xl border border-white/10 bg-white/[0.02] space-y-2">
                      <div className="text-[12.5px] font-semibold text-[var(--ink-secondary)] flex items-center gap-1.5">
                        <Globe className="w-3.5 h-3.5 text-cyan-400" />
                        网络与安全声明
                      </div>
                      <p className="text-[12.5px] text-[var(--ink-muted)]">
                        {detail.network?.allowed
                          ? `允许联网域名：${(detail.network.domains || []).join(', ') || '已声明'}`
                          : '默认完全离线（禁止外部网络请求）'}
                      </p>
                      <p className="text-[11.5px] font-mono text-[var(--ink-faint)] flex items-center gap-1">
                        <FileCode2 className="w-3 h-3" />
                        完整性清单：{detail.files?.length || 0} 个文件 (SHA-256)
                      </p>
                    </div>
                  </div>

                  {/* Changelog / Readme */}
                  {(detail.changelog || detail.readme) && (
                    <div className="p-3.5 rounded-2xl border border-white/10 bg-[#060911]/80 space-y-2">
                      <div className="text-[12.5px] font-semibold text-[var(--ink-secondary)]">
                        {detail.changelog ? '更新日志' : 'README'}
                      </div>
                      <pre className="text-[12.5px] font-mono text-[var(--ink-muted)] whitespace-pre-wrap max-h-40 overflow-y-auto">
                        {detail.changelog || detail.readme}
                      </pre>
                    </div>
                  )}

                  {/* Actions */}
                  <div className="pt-2 flex flex-wrap items-center justify-between gap-3">
                    <span className="text-[12px] text-[var(--ink-muted)]">
                      提示：在 7FA4 Chat 桌面端「工具中心」可直接一键安装并自动校验完整性。
                    </span>
                    <a
                      href={sitePath(`api/tools/${encodeURIComponent(detail.id)}/download`)}
                      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-white text-[#050811] text-[13.5px] font-semibold hover:opacity-92 transition-opacity"
                    >
                      <Download className="w-4 h-4" />
                      下载工具包 (.zip)
                      <ExternalLink className="w-3.5 h-3.5 opacity-60" />
                    </a>
                  </div>
                </>
              )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

import { useState } from 'react';
import { motion } from 'motion/react';
import { Check, Copy } from 'lucide-react';
import { handlePointerSpotlight } from '../utils/format';
import { WEB_APP_URL } from '../utils/webApp';

function CopyChip({ value }) {
  const [copied, setCopied] = useState(false);

  const onCopy = () => {
    navigator.clipboard?.writeText(value).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }).catch(() => {});
  };

  return (
    <button
      type="button"
      onClick={onCopy}
      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border-hairline)] bg-white/[0.06] light:bg-white text-xs text-[var(--ink-primary)] hover:border-[var(--border-strong)] transition-colors shrink-0 cursor-pointer"
    >
      {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-[var(--ink-muted)]" />}
      <span>{copied ? '已复制' : '复制'}</span>
    </button>
  );
}

export default function ArchitectureStrip({ reducedMotion }) {
  const cardMotion = (delay = 0) =>
    reducedMotion
      ? {}
      : {
          initial: { opacity: 0, y: 38, scale: 0.96, filter: 'blur(6px)' },
          whileInView: { opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' },
          viewport: { once: true, amount: 0.25 },
          transition: { duration: 0.62, delay, ease: [0.22, 1, 0.36, 1] }
        };

  return (
    <section id="architecture" className="py-16 sm:py-24">
      <div className="max-w-[1160px] mx-auto px-6">
        <motion.header {...cardMotion(0)} className="max-w-[640px] mb-10">
          <p className="font-mono text-xs tracking-[0.14em] uppercase text-cyan-400 light:text-cyan-700 mb-3">
            跨端架构与开源生态
          </p>
          <h2 className="text-[clamp(26px,3.6vw,40px)] font-bold tracking-tight text-[var(--ink-primary)] mb-3">
            一套代码底座，全端一致体验
          </h2>
          <p className="text-[15px] text-[var(--ink-muted)] leading-relaxed">
            桌面端基于 Electron 41 原生标题栏与主进程 Node.js 消息引擎（内置 Chromium 与运行时，Linux 分发包无需额外系统库）；Android 端基于 Capacitor 7 复用同一套 Vue 3 渲染层；网页版升级为可安装的 Web PWA；配合开源零依赖的 <code className="font-mono text-xs px-1.5 py-0.5 rounded bg-white/8 light:bg-slate-100">server</code> 分支后端，即可完整自托管。
          </p>
        </motion.header>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <motion.article
            {...cardMotion(0.04)}
            onPointerMove={handlePointerSpotlight}
            className="spotlight-card rounded-3xl border border-[var(--border-hairline)] hover:border-[var(--border-strong)] p-7 flex flex-col gap-4 transition-colors"
          >
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-xl font-semibold text-[var(--ink-primary)]">多端直连 · 多后端与 Web PWA</h3>
              <span className="font-mono text-[11px] px-2.5 py-0.5 rounded-full border border-cyan-400/35 bg-cyan-400/10 text-cyan-400 light:text-cyan-700">
                MIT · 零广告
              </span>
            </div>
            <p className="text-[14.5px] text-[var(--ink-muted)] leading-relaxed">
              无需单独注册，直接使用 7FA4 账号登录（校外 <code className="font-mono text-xs px-1.5 py-0.5 rounded bg-white/8 light:bg-slate-100">jx.7fa4.cn</code> / 校内 <code className="font-mono text-xs px-1.5 py-0.5 rounded bg-white/8 light:bg-slate-100">in.7fa4.cn</code>），也可在登录页一键切至自建开源后端，按 <code className="font-mono text-xs px-1.5 py-0.5 rounded bg-white/8 light:bg-slate-100">serverId</code> 严格隔离数据。
            </p>
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl border border-[var(--border-hairline)] bg-black/35 light:bg-slate-100">
              <code className="font-mono text-xs text-[var(--ink-secondary)] truncate">{WEB_APP_URL}</code>
              <CopyChip value={WEB_APP_URL} />
            </div>
            <div className="flex flex-wrap gap-2 mt-auto pt-1">
              {['Windows x64 / arm64', 'macOS Apple Silicon', 'Linux AppImage / deb', 'Android APK', 'Web PWA', 'Self-hosted server'].map((t) => (
                <span key={t} className="font-mono text-[11px] px-2.5 py-1 rounded-full border border-[var(--border-hairline)] text-[var(--ink-secondary)]">
                  {t}
                </span>
              ))}
            </div>
          </motion.article>

          <motion.article
            {...cardMotion(0.1)}
            onPointerMove={handlePointerSpotlight}
            className="spotlight-card rounded-3xl border border-[var(--border-hairline)] hover:border-[var(--border-strong)] p-7 flex flex-col gap-4 transition-colors"
          >
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-xl font-semibold text-[var(--ink-primary)]">源码可审计 · 开源自建后端</h3>
              <span className="font-mono text-[11px] px-2.5 py-0.5 rounded-full border border-[var(--border-hairline)] text-[var(--ink-muted)]">
                可复现构建
              </span>
            </div>
            <p className="text-[14.5px] text-[var(--ink-muted)] leading-relaxed">
              客户端、Tool Protocol v2 工具包与自建服务端（<code className="font-mono text-xs px-1.5 py-0.5 rounded bg-white/8 light:bg-slate-100">server</code> 分支）全部公开于 GitHub 与 GitLab。软件仅用于课程学习与学术交流，请遵守考场纪律。
            </p>
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl border border-[var(--border-hairline)] bg-black/35 light:bg-slate-100">
              <code className="font-mono text-xs text-[var(--ink-secondary)] truncate">git clone https://github.com/for-fo-f-zsq/7fa4-chat.git</code>
              <CopyChip value="git clone https://github.com/for-fo-f-zsq/7fa4-chat.git" />
            </div>
            <div className="flex flex-wrap gap-5 mt-auto pt-1 text-[13.5px] text-cyan-400 light:text-cyan-700">
              <a href="feedback/" className="hover:underline">提交意见反馈 →</a>
              <a href="https://github.com/for-fo-f-zsq/7fa4-chat/tree/server" target="_blank" rel="noopener" className="hover:underline">
                自建后端（server 分支）→
              </a>
              <a href="https://jx.7fa4.cn:9080/student-archive/7fa4-chat" target="_blank" rel="noopener" className="hover:underline">
                GitLab 镜像 →
              </a>
            </div>
          </motion.article>
        </div>
      </div>
    </section>
  );
}

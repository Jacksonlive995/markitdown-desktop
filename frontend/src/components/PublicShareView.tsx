import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast, Toaster } from "sonner";
import {
  ArrowLeft,
  BookOpen,
  CalendarClock,
  Cpu,
  Download,
  Eye,
  FileWarning,
  Image as ImageIcon,
  ListTree,
  Loader2,
  Moon,
  RefreshCw,
  Sun,
  User,
} from "lucide-react";
import {
  fetchPublicShare,
  getPublicShareAssetUrl,
  getPublicShareDownloadUrl,
  normalizeBaseUrl,
  triggerBlobDownload,
} from "../api";
import { useUiStore } from "../stores/ui-store";
import type { PublicShareResponse, ReaderTypography } from "../types";
import { analyzeMarkdown, extractToc } from "../utils/markdown";
import { MarkdownPreview } from "./MarkdownPreview";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";
import { cn } from "@/lib/utils";

interface PublicShareViewProps {
  token: string;
  onBackToApp: () => void;
}

const SHARE_READER_TYPOGRAPHY: ReaderTypography = {
  font: "sans",
  fontSize: 16,
  width: "standard",
};

function resolvePublicApiBaseUrl(configuredBaseUrl: string): string {
  try {
    const hasSavedConfig = Boolean(localStorage.getItem("markitdown_v1_config"));
    if (hasSavedConfig && configuredBaseUrl.trim()) {
      return normalizeBaseUrl(configuredBaseUrl);
    }
    const { protocol, hostname, origin } = window.location;
    const isHttp = protocol === "http:" || protocol === "https:";
    const isLocalHost = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
    if (isHttp && !isLocalHost && origin) {
      return normalizeBaseUrl(origin);
    }
  } catch {
    // fallback to configured base URL
  }
  return normalizeBaseUrl(configuredBaseUrl);
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getExpiryMeta(expiresAt: string | null): {
  label: string;
  variant: "secondary" | "warning" | "destructive";
} {
  if (!expiresAt) {
    return { label: "永久有效", variant: "secondary" };
  }
  const ts = new Date(expiresAt).getTime();
  if (Number.isNaN(ts)) {
    return { label: `有效期至 ${expiresAt}`, variant: "secondary" };
  }
  const diffMs = ts - Date.now();
  if (diffMs <= 0) {
    return { label: "已过期", variant: "destructive" };
  }
  if (diffMs < 24 * 60 * 60 * 1000) {
    const hours = Math.max(1, Math.ceil(diffMs / (60 * 60 * 1000)));
    return { label: `约 ${hours} 小时后过期`, variant: "warning" };
  }
  return { label: `有效期至 ${formatDateTime(expiresAt)}`, variant: "secondary" };
}

export function PublicShareView({ token, onBackToApp }: PublicShareViewProps) {
  const { config, setConfig } = useUiStore();
  const [systemDark, setSystemDark] = useState<boolean>(
    () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false,
  );
  const [data, setData] = useState<PublicShareResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const [mobileTocOpen, setMobileTocOpen] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const baseUrl = useMemo(() => resolvePublicApiBaseUrl(config.baseUrl), [config.baseUrl]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const handler = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  const effectiveDark = config.theme === "system" ? systemDark : config.theme === "dark";

  useEffect(() => {
    document.documentElement.classList.toggle("dark", effectiveDark);
    document.documentElement.setAttribute("data-theme", effectiveDark ? "dark" : "light");
  }, [effectiveDark]);

  const toggleTheme = () => {
    setConfig((prev) => ({ ...prev, theme: effectiveDark ? "light" : "dark" }));
  };

  const loadShare = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchPublicShare({ baseUrl }, token);
      setData(res);
    } catch (err) {
      setData(null);
      setError(err instanceof Error ? err.message : "分享链接不存在或已失效");
    } finally {
      setLoading(false);
    }
  }, [baseUrl, token]);

  useEffect(() => {
    loadShare();
  }, [loadShare]);

  useEffect(() => {
    const prevTitle = document.title;
    if (data?.share.title) {
      document.title = `${data.share.title} — MarkItDown 分享`;
    }
    return () => {
      document.title = prevTitle;
    };
  }, [data?.share.title]);

  const toc = useMemo(() => extractToc(data?.markdown ?? ""), [data?.markdown]);
  const stats = useMemo(() => analyzeMarkdown(data?.markdown ?? ""), [data?.markdown]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || toc.length === 0) return;

    const onScroll = () => {
      const scrollTop = container.scrollTop;
      let currentId = toc[0]?.id ?? null;
      for (const item of toc) {
        const el = document.getElementById(item.id);
        if (el && el.offsetTop - 96 <= scrollTop) {
          currentId = item.id;
        }
      }
      setActiveHeadingId(currentId);
    };

    onScroll();
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => container.removeEventListener("scroll", onScroll);
  }, [toc]);

  const scrollToHeading = (headingId: string) => {
    const el = document.getElementById(headingId);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      setActiveHeadingId(headingId);
      setMobileTocOpen(false);
    }
  };

  const resolveShareAssetUrl = useCallback(
    (assetFilename: string) => getPublicShareAssetUrl({ baseUrl }, token, assetFilename),
    [baseUrl, token],
  );

  const handleDownloadMarkdown = async () => {
    if (!data?.share.allow_download) return;
    setDownloading(true);
    try {
      const url = getPublicShareDownloadUrl({ baseUrl }, token);
      const res = await fetch(url);
      if (!res.ok) {
        let msg = `下载失败 (${res.status})`;
        try {
          const parsed = (await res.json()) as { detail?: string };
          if (parsed.detail) msg = parsed.detail;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const rawStem = (data.share.title || data.share.filename || "shared-document")
        .replace(/\.[^.]+$/, "")
        .replace(/[\\/:*?"<>|]/g, "_")
        .trim();
      triggerBlobDownload(blob, `${rawStem || "shared-document"}.md`);
      toast.success("已下载 Markdown 文件");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "下载 Markdown 失败");
    } finally {
      setDownloading(false);
    }
  };

  const expiryMeta = data ? getExpiryMeta(data.share.expires_at) : null;

  return (
    <div className="flex h-full flex-col bg-background text-foreground safe-top">
      <Toaster
        position="bottom-right"
        theme={effectiveDark ? "dark" : "light"}
        richColors
        closeButton
      />

      {/* Minimalist Public Reader Header */}
      <header className="z-20 flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-toolbar glass px-3 sm:px-5">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-primary to-[#5856d6] text-xs font-bold text-white shadow-2xs">
            M
          </div>
          <div className="flex items-center gap-2 min-w-0">
            <span className="hidden text-[13px] font-semibold tracking-tight sm:inline">
              MarkItDown
            </span>
            <Badge variant="default" className="shrink-0">
              只读分享
            </Badge>
            {data?.share.title && (
              <>
                <span className="hidden text-muted-foreground/40 md:inline">/</span>
                <span
                  className="hidden truncate max-w-[260px] lg:max-w-[380px] text-[13px] font-medium text-foreground md:inline"
                  title={data.share.title}
                >
                  {data.share.title}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {data && toc.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setMobileTocOpen(true)}
              className="lg:hidden h-7.5 gap-1"
            >
              <ListTree className="h-3.5 w-3.5" />
              <span>目录</span>
            </Button>
          )}

          {data?.share.allow_download && (
            <Button
              size="sm"
              onClick={handleDownloadMarkdown}
              disabled={downloading}
              className="h-7.5 gap-1.5"
            >
              {downloading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              <span>下载 .md</span>
            </Button>
          )}

          <Button
            variant="ghost"
            size="icon-sm"
            onClick={toggleTheme}
            title="切换浅色 / 深色主题"
            aria-label="切换浅色 / 深色主题"
          >
            {effectiveDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </Button>

          <Button
            variant="secondary"
            size="sm"
            onClick={onBackToApp}
            className="h-7.5 gap-1"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">进入工作台</span>
          </Button>
        </div>
      </header>

      {/* Main Content Area */}
      {loading ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-primary/12 text-primary">
            <Loader2 className="h-6 w-6 animate-spin" />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">正在加载分享文档...</p>
            <p className="text-xs text-muted-foreground">正在安全获取只读内容与排版大纲</p>
          </div>
        </div>
      ) : error || !data ? (
        <div className="flex flex-1 flex-col items-center justify-center p-6">
          <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 text-center shadow-card space-y-4">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-destructive/12 text-destructive">
              <FileWarning className="h-6 w-6" />
            </div>
            <div className="space-y-1.5">
              <h1 className="text-base font-semibold text-foreground">分享链接已失效或不存在</h1>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {error || "该分享链接可能已被作者撤销、超过有效期，或链接地址有误。"}
              </p>
            </div>
            <div className="flex items-center justify-center gap-2 pt-1">
              <Button variant="secondary" size="sm" onClick={loadShare}>
                <RefreshCw className="h-3.5 w-3.5" />
                <span>重新加载</span>
              </Button>
              <Button size="sm" onClick={onBackToApp}>
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>前往 MarkItDown</span>
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-1 min-h-0 overflow-hidden">
          {/* Desktop Sticky TOC Rail */}
          {toc.length > 0 && (
            <aside className="hidden lg:flex w-64 shrink-0 flex-col border-r border-border bg-sidebar/60">
              <div className="flex items-center gap-2 border-b border-border/70 px-4 py-3 text-xs font-semibold text-muted-foreground">
                <ListTree className="h-3.5 w-3.5 text-primary" />
                <span>文档目录 ({toc.length})</span>
              </div>
              <nav className="flex-1 overflow-y-auto px-2.5 py-3 space-y-0.5">
                {toc.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => scrollToHeading(item.id)}
                    style={{ paddingLeft: `${Math.max(0, item.level - 1) * 12 + 10}px` }}
                    className={cn(
                      "block w-full truncate rounded-lg py-1.5 pr-2.5 text-left text-xs transition-colors",
                      activeHeadingId === item.id
                        ? "bg-primary/12 font-semibold text-primary"
                        : "text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                    title={item.text}
                  >
                    {item.text}
                  </button>
                ))}
              </nav>
            </aside>
          )}

          {/* Document Reading Scroll Area */}
          <div
            ref={scrollContainerRef}
            className="flex-1 overflow-y-auto px-4 py-6 sm:px-8 sm:py-9"
          >
            <div className="mx-auto max-w-[780px]">
              {/* Document Header Metadata Card */}
              <div className="mb-7 rounded-2xl border border-border bg-card p-5 sm:p-6 shadow-card space-y-3.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1 min-w-0">
                    <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground break-words">
                      {data.share.title}
                    </h1>
                    {data.share.filename && data.share.filename !== data.share.title && (
                      <p className="text-xs text-muted-foreground truncate">
                        原文件名：{data.share.filename}
                      </p>
                    )}
                  </div>
                  {expiryMeta && (
                    <Badge variant={expiryMeta.variant} className="shrink-0">
                      <CalendarClock className="h-3 w-3" />
                      <span>{expiryMeta.label}</span>
                    </Badge>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/70 pt-3 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <User className="h-3.5 w-3.5 text-primary" />
                    <span className="font-medium text-foreground">
                      {data.share.owner_display_name || "匿名作者"}
                    </span>
                  </span>

                  {data.share.engine_used && (
                    <span className="inline-flex items-center gap-1.5">
                      <Cpu className="h-3.5 w-3.5" />
                      <span>引擎：{data.share.engine_used}</span>
                    </span>
                  )}

                  <span className="inline-flex items-center gap-1.5">
                    <Eye className="h-3.5 w-3.5" />
                    <span>{data.share.view_count.toLocaleString()} 次浏览</span>
                  </span>

                  <span className="inline-flex items-center gap-1.5">
                    <BookOpen className="h-3.5 w-3.5" />
                    <span>
                      {stats.words.toLocaleString()} 词 · 约 {stats.readingMinutes || 1} 分钟阅读
                    </span>
                  </span>

                  {data.share.assets && data.share.assets.length > 0 && (
                    <span className="inline-flex items-center gap-1.5">
                      <ImageIcon className="h-3.5 w-3.5" />
                      <span>{data.share.assets.length} 张插图</span>
                    </span>
                  )}
                </div>
              </div>

              {/* Rendered Markdown Document */}
              <div className="rounded-2xl border border-border/80 bg-card px-5 py-6 sm:px-9 sm:py-8 shadow-card">
                <MarkdownPreview
                  markdown={data.markdown}
                  typography={SHARE_READER_TYPOGRAPHY}
                  resolveAssetUrl={resolveShareAssetUrl}
                />
              </div>

              {/* Footer Attribution */}
              <footer className="mt-8 pb-6 text-center text-[11px] text-muted-foreground">
                由 MarkItDown Enterprise Studio 生成的公开只读文档 · 分享创建于{" "}
                {formatDateTime(data.share.created_at)}
              </footer>
            </div>
          </div>
        </div>
      )}

      {/* Mobile TOC Dialog */}
      <Dialog open={mobileTocOpen} onOpenChange={setMobileTocOpen}>
        <DialogContent className="max-w-sm max-h-[75vh] flex flex-col">
          <DialogHeader>
            <DialogTitle className="text-sm">文档目录大纲 ({toc.length})</DialogTitle>
          </DialogHeader>
          <nav className="flex-1 overflow-y-auto space-y-0.5 pr-1">
            {toc.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => scrollToHeading(item.id)}
                style={{ paddingLeft: `${Math.max(0, item.level - 1) * 12 + 10}px` }}
                className={cn(
                  "block w-full truncate rounded-lg py-1.5 pr-2.5 text-left text-xs transition-colors",
                  activeHeadingId === item.id
                    ? "bg-primary/12 font-semibold text-primary"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                {item.text}
              </button>
            ))}
          </nav>
        </DialogContent>
      </Dialog>
    </div>
  );
}

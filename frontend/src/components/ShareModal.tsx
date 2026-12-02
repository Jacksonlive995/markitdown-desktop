import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  AlertCircle,
  Check,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Share2,
  Trash2,
} from "lucide-react";
import { buildShareUrl, createTaskShare, listTaskShares, revokeShare } from "../api";
import type { ConversionTask, ServerConfig, ShareLinkPublic } from "../types";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { cn } from "@/lib/utils";

interface ShareModalProps {
  open: boolean;
  config: ServerConfig;
  task: ConversionTask;
  onClose: () => void;
}

const EXPIRY_OPTIONS: { label: string; value: number | null }[] = [
  { label: "24 小时", value: 24 },
  { label: "7 天", value: 168 },
  { label: "30 天", value: 720 },
  { label: "永久有效", value: null },
];

function formatDateTime(iso?: string | null): string {
  if (!iso) return "永久有效";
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

function getShareStatus(share: ShareLinkPublic): {
  label: string;
  variant: "success" | "secondary" | "destructive";
  usable: boolean;
} {
  if (share.revoked_at) {
    return { label: "已撤销", variant: "secondary", usable: false };
  }
  if (!share.is_active) {
    return { label: "已过期", variant: "destructive", usable: false };
  }
  if (share.expires_at && new Date(share.expires_at).getTime() <= Date.now()) {
    return { label: "已过期", variant: "destructive", usable: false };
  }
  return { label: "生效中", variant: "success", usable: true };
}

export function ShareModal({ open, config, task, onClose }: ShareModalProps) {
  const [title, setTitle] = useState(task.filename);
  const [expiresInHours, setExpiresInHours] = useState<number | null>(168);
  const [allowDownload, setAllowDownload] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [shares, setShares] = useState<ShareLinkPublic[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [justCreated, setJustCreated] = useState<ShareLinkPublic | null>(null);

  const fetchShares = useCallback(async () => {
    setLoadingList(true);
    setError(null);
    try {
      const list = await listTaskShares(config, task.task_id);
      setShares(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载分享列表失败");
    } finally {
      setLoadingList(false);
    }
  }, [config, task.task_id]);

  useEffect(() => {
    if (open) {
      setTitle(task.filename);
      setExpiresInHours(168);
      setAllowDownload(true);
      setJustCreated(null);
      setError(null);
      fetchShares();
    }
  }, [open, task.task_id, task.filename, fetchShares]);

  const handleCopyUrl = async (share: ShareLinkPublic) => {
    const url = buildShareUrl(share.token);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(share.id);
      toast.success("已复制只读分享链接");
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === share.id ? null : prev));
      }, 1800);
    } catch {
      toast.error("复制失败，请手动选中链接复制");
    }
  };

  const handleCreateShare = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmed = title.trim();
    if (trimmed.length > 120) {
      setError("分享标题不能超过 120 个字符");
      return;
    }

    setCreating(true);
    try {
      const created = await createTaskShare(config, task.task_id, {
        title: trimmed || task.filename,
        expires_in_hours: expiresInHours,
        allow_download: allowDownload,
      });
      setShares((prev) => [created, ...prev]);
      setJustCreated(created);
      toast.success("只读分享链接已生成");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "创建分享链接失败";
      setError(msg);
      toast.error(msg);
    } finally {
      setCreating(false);
    }
  };

  const handleRevokeShare = async (share: ShareLinkPublic) => {
    setRevokingId(share.id);
    try {
      await revokeShare(config, share.id);
      const nowIso = new Date().toISOString();
      setShares((prev) =>
        prev.map((s) =>
          s.id === share.id ? { ...s, is_active: false, revoked_at: nowIso } : s,
        ),
      );
      if (justCreated?.id === share.id) {
        setJustCreated(null);
      }
      toast.success("已撤销该分享链接，外部访客将无法继续访问");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "撤销分享失败");
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-xl max-h-[88vh] flex flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Share2 className="h-4 w-4 text-primary" />
            <span>外部分享只读链接</span>
          </DialogTitle>
          <DialogDescription className="truncate">
            为「{task.filename}」生成公开只读链接，访客免登录即可安全阅读 Markdown 与文档插图
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto space-y-4 pr-0.5">
          {error && (
            <div className="flex items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Create Share Form */}
          <form
            onSubmit={handleCreateShare}
            className="rounded-2xl border border-border bg-muted/30 p-4 space-y-3.5"
          >
            <div className="space-y-1.5">
              <label
                htmlFor="share-title-input"
                className="text-xs font-semibold text-muted-foreground"
              >
                分享页展示标题
              </label>
              <input
                id="share-title-input"
                type="text"
                maxLength={120}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={task.filename}
                className="h-8.5 w-full rounded-lg border border-border bg-background px-3 text-xs text-foreground outline-none focus:border-primary"
              />
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-semibold text-muted-foreground">链接有效期</span>
              <div className="grid grid-cols-4 gap-1.5">
                {EXPIRY_OPTIONS.map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    onClick={() => setExpiresInHours(opt.value)}
                    className={cn(
                      "rounded-lg border px-2 py-1.5 text-xs font-medium transition-all",
                      expiresInHours === opt.value
                        ? "border-primary bg-primary/12 text-primary shadow-2xs"
                        : "border-border bg-background text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-card px-3 py-2.5">
              <div className="space-y-0.5">
                <div className="text-xs font-medium text-foreground">允许访客下载 Markdown</div>
                <div className="text-[11px] text-muted-foreground">
                  关闭后访客仅可在线阅读，下载接口将返回 403 拒绝
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={allowDownload}
                onClick={() => setAllowDownload((v) => !v)}
                className={cn(
                  "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors",
                  allowDownload ? "bg-primary" : "bg-secondary",
                )}
              >
                <span
                  className={cn(
                    "inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform",
                    allowDownload ? "translate-x-4.5" : "translate-x-0.5",
                  )}
                />
              </button>
            </div>

            <div className="flex justify-end">
              <Button type="submit" size="sm" disabled={creating}>
                {creating ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
                <span>生成只读分享链接</span>
              </Button>
            </div>
          </form>

          {/* Newly Created Share Highlight */}
          {justCreated && (
            <div className="rounded-2xl border border-primary/30 bg-primary/8 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary">
                  <Link2 className="h-3.5 w-3.5" />
                  <span>新分享链接已就绪</span>
                </span>
                <Badge variant="default">
                  {justCreated.expires_at
                    ? `至 ${formatDateTime(justCreated.expires_at)}`
                    : "永久有效"}
                </Badge>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  readOnly
                  value={buildShareUrl(justCreated.token)}
                  onFocus={(e) => e.currentTarget.select()}
                  className="h-8 flex-1 rounded-lg border border-primary/25 bg-background px-2.5 font-mono text-[11px] text-foreground outline-none"
                />
                <Button size="sm" onClick={() => handleCopyUrl(justCreated)} className="h-8 shrink-0">
                  {copiedId === justCreated.id ? (
                    <>
                      <Check className="h-3.5 w-3.5" />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>复制链接</span>
                    </>
                  )}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="icon-sm"
                  className="h-8 w-8 shrink-0"
                  title="在新窗口打开预览"
                  onClick={() =>
                    window.open(buildShareUrl(justCreated.token), "_blank", "noopener,noreferrer")
                  }
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          )}

          {/* Existing Shares List */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-semibold text-muted-foreground">
                当前文档已有分享 ({shares.length})
              </h4>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={fetchShares}
                disabled={loadingList}
              >
                <RefreshCw className={cn("h-3 w-3", loadingList && "animate-spin text-primary")} />
                <span>刷新</span>
              </Button>
            </div>

            {loadingList && shares.length === 0 ? (
              <div className="flex items-center justify-center gap-2 rounded-xl border border-border/70 py-8 text-xs text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin text-primary" />
                <span>正在加载分享记录...</span>
              </div>
            ) : shares.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border py-7 text-center text-xs text-muted-foreground">
                暂未为该文档创建外部分享链接
              </div>
            ) : (
              <div className="space-y-2">
                {shares.map((share) => {
                  const st = getShareStatus(share);
                  const url = buildShareUrl(share.token);
                  return (
                    <div
                      key={share.id}
                      className={cn(
                        "rounded-xl border border-border bg-card p-3 space-y-2 transition-opacity",
                        !st.usable && "opacity-65",
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="truncate text-xs font-semibold text-foreground">
                              {share.title}
                            </span>
                            <Badge variant={st.variant}>{st.label}</Badge>
                            {share.allow_download ? (
                              <Badge variant="outline">
                                <Download className="h-2.5 w-2.5" />
                                可下载
                              </Badge>
                            ) : (
                              <Badge variant="outline">仅阅读</Badge>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                            <span className="inline-flex items-center gap-1">
                              <Eye className="h-3 w-3" />
                              <span>{share.view_count} 次浏览</span>
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <Clock className="h-3 w-3" />
                              <span>
                                {share.expires_at
                                  ? `过期：${formatDateTime(share.expires_at)}`
                                  : "永久有效"}
                              </span>
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          {st.usable && (
                            <>
                              <Button
                                type="button"
                                variant="secondary"
                                size="xs"
                                onClick={() => handleCopyUrl(share)}
                              >
                                {copiedId === share.id ? (
                                  <Check className="h-3 w-3 text-success" />
                                ) : (
                                  <Copy className="h-3 w-3" />
                                )}
                                <span>{copiedId === share.id ? "已复制" : "复制"}</span>
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                title="新窗口打开"
                                onClick={() => window.open(url, "_blank", "noopener,noreferrer")}
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </Button>
                              <Button
                                type="button"
                                variant="destructive"
                                size="xs"
                                disabled={revokingId === share.id}
                                onClick={() => handleRevokeShare(share)}
                              >
                                {revokingId === share.id ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Trash2 className="h-3 w-3" />
                                )}
                                <span>撤销</span>
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                      {st.usable && (
                        <div className="truncate rounded-md bg-muted/45 px-2 py-1 font-mono text-[10.5px] text-muted-foreground">
                          {url}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <DialogFooter className="border-t border-border pt-3">
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>
            完成
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

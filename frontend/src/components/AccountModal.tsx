import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  HardDrive,
  KeyRound,
  Link2,
  Loader2,
  LogOut,
  Plus,
  RefreshCw,
  Share2,
  ShieldCheck,
  Terminal,
  Trash2,
  User,
  Zap,
} from "lucide-react";
import {
  buildShareUrl,
  changePassword,
  createApiKey,
  fetchCurrentUser,
  listApiKeys,
  listMyShares,
  normalizeBaseUrl,
  revokeApiKey,
  revokeShare,
  updateCurrentUser,
} from "../api";
import type {
  ApiKeyPublic,
  CreateApiKeyResponse,
  ServerConfig,
  ShareLinkPublic,
  UserPublic,
} from "../types";
import { formatBytes } from "../utils/markdown";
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

export type AccountModalTab = "profile" | "api-keys" | "shares";

interface AccountModalProps {
  open: boolean;
  config: ServerConfig;
  user: UserPublic;
  initialTab?: AccountModalTab;
  onUserUpdated: (user: UserPublic) => void;
  onLogout: () => void;
  onClose: () => void;
}

const API_KEY_EXPIRY_OPTIONS: { label: string; value: number | null }[] = [
  { label: "30 天", value: 30 },
  { label: "90 天", value: 90 },
  { label: "180 天", value: 180 },
  { label: "365 天", value: 365 },
  { label: "永不过期", value: null },
];

export function getUserInitials(user: Pick<UserPublic, "display_name" | "username">): string {
  const source = (user.display_name || user.username || "U").trim();
  if (!source) return "U";
  if (/[\u4e00-\u9fff]/.test(source[0])) {
    return source[0];
  }
  const parts = source.split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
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

function validateNewPassword(password: string): string | null {
  if (password.length < 8 || password.length > 128) {
    return "新密码长度需在 8 至 128 个字符之间";
  }
  if (!/[a-zA-Z]/.test(password) || !/\d/.test(password)) {
    return "新密码必须同时包含至少 1 个英文字母和 1 个数字";
  }
  return null;
}

function getApiKeyStatus(item: ApiKeyPublic): {
  label: string;
  variant: "success" | "secondary" | "destructive";
  usable: boolean;
} {
  if (item.revoked_at) {
    return { label: "已吊销", variant: "secondary", usable: false };
  }
  if (!item.is_active) {
    return { label: "已过期", variant: "destructive", usable: false };
  }
  if (item.expires_at && new Date(item.expires_at).getTime() <= Date.now()) {
    return { label: "已过期", variant: "destructive", usable: false };
  }
  return { label: "有效", variant: "success", usable: true };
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

export function AccountModal({
  open,
  config,
  user,
  initialTab = "profile",
  onUserUpdated,
  onLogout,
  onClose,
}: AccountModalProps) {
  const [activeTab, setActiveTab] = useState<AccountModalTab>(initialTab);
  const [refreshingProfile, setRefreshingProfile] = useState(false);

  // Profile edit state
  const [displayName, setDisplayName] = useState(user.display_name);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  // Password change state
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPasswords, setShowPasswords] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState(false);

  // API Keys state
  const [apiKeys, setApiKeys] = useState<ApiKeyPublic[]>([]);
  const [loadingKeys, setLoadingKeys] = useState(false);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyExpiresDays, setNewKeyExpiresDays] = useState<number | null>(90);
  const [creatingKey, setCreatingKey] = useState(false);
  const [createdKeySecret, setCreatedKeySecret] = useState<CreateApiKeyResponse | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [copiedCurl, setCopiedCurl] = useState(false);
  const [revokingKeyId, setRevokingKeyId] = useState<string | null>(null);

  // My Shares state
  const [myShares, setMyShares] = useState<ShareLinkPublic[]>([]);
  const [loadingShares, setLoadingShares] = useState(false);
  const [sharesError, setSharesError] = useState<string | null>(null);
  const [revokingShareId, setRevokingShareId] = useState<string | null>(null);
  const [copiedShareId, setCopiedShareId] = useState<string | null>(null);

  const loadKeys = useCallback(async () => {
    setLoadingKeys(true);
    setKeysError(null);
    try {
      const list = await listApiKeys(config);
      setApiKeys(list);
    } catch (err) {
      setKeysError(err instanceof Error ? err.message : "加载 API Key 列表失败");
    } finally {
      setLoadingKeys(false);
    }
  }, [config]);

  const loadShares = useCallback(async () => {
    setLoadingShares(true);
    setSharesError(null);
    try {
      const list = await listMyShares(config);
      setMyShares(list);
    } catch (err) {
      setSharesError(err instanceof Error ? err.message : "加载我的分享列表失败");
    } finally {
      setLoadingShares(false);
    }
  }, [config]);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
      setDisplayName(user.display_name);
      setProfileError(null);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPasswordError(null);
      setPasswordSuccess(false);
      setKeysError(null);
      setSharesError(null);
    } else {
      // Never retain one-time plaintext API key secret in memory after closing modal
      setCreatedKeySecret(null);
      setCopiedSecret(false);
      setCopiedCurl(false);
    }
  }, [open, initialTab, user.display_name]);

  useEffect(() => {
    if (!open) return;
    if (activeTab === "api-keys") {
      loadKeys();
    } else if (activeTab === "shares") {
      loadShares();
    }
  }, [open, activeTab, loadKeys, loadShares]);

  const storageQuotaBytes = Math.max(1, user.storage_quota_mb) * 1024 * 1024;
  const storagePct = Math.min(100, Math.round((user.storage_used_bytes / storageQuotaBytes) * 100));
  const dailyTaskPct =
    user.daily_task_limit > 0
      ? Math.min(100, Math.round((user.today_task_count / user.daily_task_limit) * 100))
      : 0;

  const activeKeyCount = apiKeys.filter((k) => getApiKeyStatus(k).usable).length;

  const handleRefreshProfile = async () => {
    setRefreshingProfile(true);
    try {
      const fresh = await fetchCurrentUser(config);
      onUserUpdated(fresh);
      toast.success("已同步最新账户与配额信息");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "刷新账户信息失败");
    } finally {
      setRefreshingProfile(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setProfileError(null);

    const trimmed = displayName.trim();
    if (!trimmed) {
      setProfileError("显示名称不能为空");
      return;
    }
    if (trimmed.length > 64) {
      setProfileError("显示名称不能超过 64 个字符");
      return;
    }

    setSavingProfile(true);
    try {
      const updated = await updateCurrentUser(config, { display_name: trimmed });
      onUserUpdated(updated);
      toast.success("个人显示名称已更新");
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : "更新个人资料失败");
    } finally {
      setSavingProfile(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordError(null);
    setPasswordSuccess(false);

    if (!currentPassword) {
      setPasswordError("请输入当前密码");
      return;
    }
    const pwdErr = validateNewPassword(newPassword);
    if (pwdErr) {
      setPasswordError(pwdErr);
      return;
    }
    if (newPassword === currentPassword) {
      setPasswordError("新密码不能与当前密码相同");
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError("两次输入的新密码不一致");
      return;
    }

    setSavingPassword(true);
    try {
      await changePassword(config, {
        current_password: currentPassword,
        new_password: newPassword,
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPasswordSuccess(true);
      toast.success("密码已修改，旧设备登录凭证已全部失效");
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : "修改密码失败");
    } finally {
      setSavingPassword(false);
    }
  };

  const handleCreateApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setKeysError(null);
    const trimmed = newKeyName.trim();
    if (!trimmed) {
      setKeysError("请输入 API Key 名称（例如：CI 自动化脚本）");
      return;
    }
    if (trimmed.length > 64) {
      setKeysError("API Key 名称不能超过 64 个字符");
      return;
    }

    setCreatingKey(true);
    try {
      const created = await createApiKey(config, {
        name: trimmed,
        expires_in_days: newKeyExpiresDays,
      });
      setApiKeys((prev) => [created.api_key, ...prev]);
      setCreatedKeySecret(created);
      setNewKeyName("");
      setCopiedSecret(false);
      setCopiedCurl(false);
      toast.success("API Key 已创建，请立即复制并妥善保存");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "创建 API Key 失败";
      setKeysError(msg);
      toast.error(msg);
    } finally {
      setCreatingKey(false);
    }
  };

  const handleRevokeApiKey = async (item: ApiKeyPublic) => {
    setRevokingKeyId(item.id);
    try {
      await revokeApiKey(config, item.id);
      const nowIso = new Date().toISOString();
      setApiKeys((prev) =>
        prev.map((k) => (k.id === item.id ? { ...k, is_active: false, revoked_at: nowIso } : k)),
      );
      if (createdKeySecret?.api_key.id === item.id) {
        setCreatedKeySecret(null);
      }
      toast.success(`已吊销 API Key「${item.name}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "吊销 API Key 失败");
    } finally {
      setRevokingKeyId(null);
    }
  };

  const handleCopySecret = async () => {
    if (!createdKeySecret) return;
    try {
      await navigator.clipboard.writeText(createdKeySecret.secret);
      setCopiedSecret(true);
      toast.success("已复制明文 API Key");
      window.setTimeout(() => setCopiedSecret(false), 1800);
    } catch {
      toast.error("复制失败，请手动复制");
    }
  };

  const curlExample = createdKeySecret
    ? `curl -H "Authorization: Bearer ${createdKeySecret.secret}" "${normalizeBaseUrl(config.baseUrl)}/api/tasks"`
    : "";

  const handleCopyCurl = async () => {
    if (!curlExample) return;
    try {
      await navigator.clipboard.writeText(curlExample);
      setCopiedCurl(true);
      toast.success("已复制 curl 示例命令");
      window.setTimeout(() => setCopiedCurl(false), 1800);
    } catch {
      toast.error("复制失败，请手动复制");
    }
  };

  const handleCopyShareUrl = async (share: ShareLinkPublic) => {
    const url = buildShareUrl(share.token);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedShareId(share.id);
      toast.success("已复制只读分享链接");
      window.setTimeout(() => {
        setCopiedShareId((prev) => (prev === share.id ? null : prev));
      }, 1800);
    } catch {
      toast.error("复制失败，请手动复制");
    }
  };

  const handleRevokeMyShare = async (share: ShareLinkPublic) => {
    setRevokingShareId(share.id);
    try {
      await revokeShare(config, share.id);
      const nowIso = new Date().toISOString();
      setMyShares((prev) =>
        prev.map((s) =>
          s.id === share.id ? { ...s, is_active: false, revoked_at: nowIso } : s,
        ),
      );
      toast.success(`已撤销分享「${share.title}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "撤销分享失败");
    } finally {
      setRevokingShareId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>个人账户中心</DialogTitle>
          <DialogDescription>
            管理个人资料与安全密码、自动化 API Key 凭证以及已发布的只读分享链接
          </DialogDescription>
        </DialogHeader>

        {/* Compact Identity Header */}
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-border bg-muted/35 px-4 py-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-primary to-[#5856d6] text-xs font-bold text-white shadow-xs">
              {getUserInitials(user)}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="truncate text-sm font-semibold text-foreground">
                  {user.display_name}
                </span>
                <Badge variant={user.role === "admin" ? "default" : "secondary"}>
                  {user.role === "admin" ? (
                    <>
                      <ShieldCheck className="h-3 w-3" />
                      管理员
                    </>
                  ) : (
                    <>
                      <User className="h-3 w-3" />
                      成员
                    </>
                  )}
                </Badge>
              </div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                @{user.username} · {user.email}
              </div>
            </div>
          </div>

          <Button
            variant="ghost"
            size="icon-xs"
            onClick={handleRefreshProfile}
            disabled={refreshingProfile}
            title="同步最新账户与配额信息"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", refreshingProfile && "animate-spin text-primary")}
            />
          </Button>
        </div>

        {/* 3-Tab Segmented Navigation */}
        <div className="grid grid-cols-3 rounded-xl bg-secondary p-1 text-xs shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab("profile")}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition-all",
              activeTab === "profile"
                ? "bg-card text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <User className="h-3.5 w-3.5" />
            <span>个人资料与安全</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("api-keys")}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition-all",
              activeTab === "api-keys"
                ? "bg-card text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span>API Key</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("shares")}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition-all",
              activeTab === "shares"
                ? "bg-card text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Share2 className="h-3.5 w-3.5" />
            <span>我的分享</span>
          </button>
        </div>

        {/* Scrollable Tab Body */}
        <div className="flex-1 overflow-y-auto pr-0.5 space-y-4">
          {/* ============================================================== */}
          {/* Tab 1: Profile & Security                                      */}
          {/* ============================================================== */}
          {activeTab === "profile" && (
            <div className="space-y-4 py-0.5">
              {/* Quotas */}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="rounded-xl border border-border/80 bg-card p-3 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="inline-flex items-center gap-1 font-medium text-muted-foreground">
                      <HardDrive className="h-3 w-3 text-primary" />
                      <span>存储空间</span>
                    </span>
                    <span className="font-mono text-foreground">
                      {formatBytes(user.storage_used_bytes)} / {user.storage_quota_mb} MB
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                    <div
                      style={{ width: `${Math.max(storagePct > 0 ? 3 : 0, storagePct)}%` }}
                      className={cn(
                        "h-full rounded-full transition-all duration-300",
                        storagePct >= 95
                          ? "bg-destructive"
                          : storagePct >= 80
                            ? "bg-warning"
                            : "bg-primary",
                      )}
                    />
                  </div>
                </div>

                <div className="rounded-xl border border-border/80 bg-card p-3 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="inline-flex items-center gap-1 font-medium text-muted-foreground">
                      <Zap className="h-3 w-3 text-primary" />
                      <span>今日转换额度</span>
                    </span>
                    <span className="font-mono text-foreground">
                      {user.today_task_count} / {user.daily_task_limit} 次
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                    <div
                      style={{ width: `${Math.max(dailyTaskPct > 0 ? 3 : 0, dailyTaskPct)}%` }}
                      className={cn(
                        "h-full rounded-full transition-all duration-300",
                        dailyTaskPct >= 95
                          ? "bg-destructive"
                          : dailyTaskPct >= 80
                            ? "bg-warning"
                            : "bg-success",
                      )}
                    />
                  </div>
                </div>
              </div>

              {/* Profile Display Name Form */}
              <form
                onSubmit={handleSaveProfile}
                className="rounded-2xl border border-border bg-card p-4 space-y-3"
              >
                <div className="text-xs font-semibold text-foreground">基本资料</div>

                {profileError && (
                  <div className="flex items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    <span>{profileError}</span>
                  </div>
                )}

                <div className="space-y-1.5">
                  <label
                    htmlFor="account-display-name"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    显示名称
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="account-display-name"
                      type="text"
                      maxLength={64}
                      value={displayName}
                      onChange={(e) => {
                        setDisplayName(e.target.value);
                        setProfileError(null);
                      }}
                      placeholder="请输入显示名称"
                      className="h-8.5 flex-1 rounded-lg border border-border bg-background px-3 text-xs text-foreground outline-none focus:border-primary"
                    />
                    <Button
                      type="submit"
                      size="sm"
                      disabled={
                        savingProfile ||
                        !displayName.trim() ||
                        displayName.trim() === user.display_name
                      }
                    >
                      {savingProfile ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <span>保存名称</span>
                      )}
                    </Button>
                  </div>
                </div>

                <div className="rounded-xl border border-border bg-background/70 divide-y divide-border/60 text-xs">
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">账户 ID</span>
                    <span className="font-mono text-[11px] text-foreground">{user.id}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                      <Clock className="h-3 w-3" />
                      <span>注册时间</span>
                    </span>
                    <span className="font-mono text-[11px] text-foreground">
                      {formatDateTime(user.created_at)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                      <Clock className="h-3 w-3" />
                      <span>最近登录</span>
                    </span>
                    <span className="font-mono text-[11px] text-foreground">
                      {formatDateTime(user.last_login_at)}
                    </span>
                  </div>
                </div>
              </form>

              {/* Change Password Form */}
              <form
                onSubmit={handleChangePassword}
                className="rounded-2xl border border-border bg-card p-4 space-y-3"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-foreground">登录密码与会话安全</span>
                  <button
                    type="button"
                    onClick={() => setShowPasswords((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    {showPasswords ? (
                      <>
                        <EyeOff className="h-3 w-3" />
                        <span>隐藏密码</span>
                      </>
                    ) : (
                      <>
                        <Eye className="h-3 w-3" />
                        <span>显示密码</span>
                      </>
                    )}
                  </button>
                </div>

                {passwordError && (
                  <div className="flex items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    <span>{passwordError}</span>
                  </div>
                )}

                {passwordSuccess && (
                  <div className="flex items-start justify-between gap-2 rounded-xl border border-success/30 bg-success/10 px-3 py-2.5 text-xs">
                    <div className="flex items-start gap-2 text-success">
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>
                        密码已更新，所有历史刷新令牌已吊销。建议重新登录以获取新会话凭证。
                      </span>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() => {
                        onClose();
                        onLogout();
                      }}
                      className="shrink-0"
                    >
                      重新登录
                    </Button>
                  </div>
                )}

                <div className="space-y-1">
                  <label
                    htmlFor="account-current-pwd"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    当前密码
                  </label>
                  <input
                    id="account-current-pwd"
                    type={showPasswords ? "text" : "password"}
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={(e) => {
                      setCurrentPassword(e.target.value);
                      setPasswordError(null);
                    }}
                    placeholder="请输入当前登录密码"
                    className="h-8.5 w-full rounded-lg border border-border bg-background px-3 text-xs text-foreground outline-none focus:border-primary"
                  />
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label
                      htmlFor="account-new-pwd"
                      className="text-xs font-medium text-muted-foreground"
                    >
                      新密码
                    </label>
                    <input
                      id="account-new-pwd"
                      type={showPasswords ? "text" : "password"}
                      autoComplete="new-password"
                      value={newPassword}
                      onChange={(e) => {
                        setNewPassword(e.target.value);
                        setPasswordError(null);
                      }}
                      placeholder="8~128 位，含字母与数字"
                      className="h-8.5 w-full rounded-lg border border-border bg-background px-3 text-xs text-foreground outline-none focus:border-primary"
                    />
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="account-confirm-pwd"
                      className="text-xs font-medium text-muted-foreground"
                    >
                      确认新密码
                    </label>
                    <input
                      id="account-confirm-pwd"
                      type={showPasswords ? "text" : "password"}
                      autoComplete="new-password"
                      value={confirmPassword}
                      onChange={(e) => {
                        setConfirmPassword(e.target.value);
                        setPasswordError(null);
                      }}
                      placeholder="再次输入新密码"
                      className="h-8.5 w-full rounded-lg border border-border bg-background px-3 text-xs text-foreground outline-none focus:border-primary"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between pt-1">
                  <span className="text-[11px] text-muted-foreground">
                    修改密码后将自动吊销所有旧设备的刷新令牌
                  </span>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={
                      savingPassword || !currentPassword || !newPassword || !confirmPassword
                    }
                  >
                    {savingPassword ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <span>更新密码</span>
                    )}
                  </Button>
                </div>
              </form>
            </div>
          )}

          {/* ============================================================== */}
          {/* Tab 2: Personal API Keys                                       */}
          {/* ============================================================== */}
          {activeTab === "api-keys" && (
            <div className="space-y-4 py-0.5">
              {keysError && (
                <div className="flex items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>{keysError}</span>
                </div>
              )}

              {/* Create API Key Form */}
              <form
                onSubmit={handleCreateApiKey}
                className="rounded-2xl border border-border bg-muted/30 p-4 space-y-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-foreground">创建个人 API Key</div>
                    <div className="mt-0.5 text-[11px] text-muted-foreground">
                      支持通过 <code className="font-mono">Authorization: Bearer</code> 或{" "}
                      <code className="font-mono">X-API-Key</code> 调用文档转换与任务接口（不含管理后台与密码操作）
                    </div>
                  </div>
                  <Badge variant="secondary" className="shrink-0">
                    有效 {activeKeyCount} / 20
                  </Badge>
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_auto_auto] sm:items-end">
                  <div className="space-y-1">
                    <label
                      htmlFor="api-key-name"
                      className="text-[11px] font-medium text-muted-foreground"
                    >
                      密钥名称
                    </label>
                    <input
                      id="api-key-name"
                      type="text"
                      maxLength={64}
                      value={newKeyName}
                      onChange={(e) => {
                        setNewKeyName(e.target.value);
                        setKeysError(null);
                      }}
                      placeholder="例如：CI 自动化脚本 / Obsidian 同步"
                      className="h-8.5 w-full rounded-lg border border-border bg-background px-3 text-xs text-foreground outline-none focus:border-primary"
                    />
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="api-key-expiry"
                      className="text-[11px] font-medium text-muted-foreground"
                    >
                      有效期
                    </label>
                    <select
                      id="api-key-expiry"
                      value={newKeyExpiresDays === null ? "never" : String(newKeyExpiresDays)}
                      onChange={(e) =>
                        setNewKeyExpiresDays(
                          e.target.value === "never" ? null : Number(e.target.value),
                        )
                      }
                      className="h-8.5 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary"
                    >
                      {API_KEY_EXPIRY_OPTIONS.map((opt) => (
                        <option
                          key={opt.label}
                          value={opt.value === null ? "never" : String(opt.value)}
                        >
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <Button
                    type="submit"
                    size="sm"
                    disabled={creatingKey || !newKeyName.trim()}
                    className="h-8.5"
                  >
                    {creatingKey ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" />
                    )}
                    <span>生成 Key</span>
                  </Button>
                </div>
              </form>

              {/* One-Time Plaintext Secret Banner */}
              {createdKeySecret && (
                <div className="rounded-2xl border border-warning/40 bg-warning/10 p-4 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                      <div className="space-y-0.5">
                        <div className="text-xs font-semibold text-foreground">
                          API Key「{createdKeySecret.api_key.name}」创建成功 — 仅此一次显示明文
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          出于安全原因，服务端仅保存哈希摘要。关闭此提示或弹窗后将无法再次查看完整密钥！
                        </div>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setCreatedKeySecret(null)}
                    >
                      关闭提示
                    </Button>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      readOnly
                      value={createdKeySecret.secret}
                      onFocus={(e) => e.currentTarget.select()}
                      className="h-8.5 flex-1 rounded-lg border border-warning/30 bg-background px-3 font-mono text-[11.5px] text-foreground outline-none"
                    />
                    <Button size="sm" onClick={handleCopySecret} className="h-8.5 shrink-0">
                      {copiedSecret ? (
                        <>
                          <Check className="h-3.5 w-3.5" />
                          <span>已复制</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>复制密钥</span>
                        </>
                      )}
                    </Button>
                  </div>

                  <div className="rounded-xl border border-border/80 bg-card/90 p-2.5 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1 font-medium">
                        <Terminal className="h-3 w-3 text-primary" />
                        <span>curl 调用示例</span>
                      </span>
                      <button
                        type="button"
                        onClick={handleCopyCurl}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground"
                      >
                        {copiedCurl ? (
                          <>
                            <Check className="h-3 w-3 text-success" />
                            <span className="text-success">已复制</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            <span>复制命令</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] text-foreground">
                      {curlExample}
                    </pre>
                  </div>
                </div>
              )}

              {/* Existing API Keys List */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-muted-foreground">
                    已有 API Key ({apiKeys.length})
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={loadKeys}
                    disabled={loadingKeys}
                  >
                    <RefreshCw
                      className={cn("h-3 w-3", loadingKeys && "animate-spin text-primary")}
                    />
                    <span>刷新</span>
                  </Button>
                </div>

                {loadingKeys && apiKeys.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 rounded-xl border border-border/70 py-8 text-xs text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                    <span>正在加载 API Key 列表...</span>
                  </div>
                ) : apiKeys.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
                    暂未创建任何个人 API Key
                  </div>
                ) : (
                  <div className="space-y-2">
                    {apiKeys.map((item) => {
                      const st = getApiKeyStatus(item);
                      return (
                        <div
                          key={item.id}
                          className={cn(
                            "flex items-center justify-between gap-3 rounded-xl border border-border bg-card px-3.5 py-2.5",
                            !st.usable && "opacity-65",
                          )}
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="truncate text-xs font-semibold text-foreground">
                                {item.name}
                              </span>
                              <Badge variant={st.variant}>{st.label}</Badge>
                              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                                {item.key_prefix}•••
                              </code>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                              <span>创建：{formatDateTime(item.created_at)}</span>
                              <span>
                                最近使用：
                                {item.last_used_at ? formatDateTime(item.last_used_at) : "从未调用"}
                              </span>
                              <span>
                                过期：{item.expires_at ? formatDateTime(item.expires_at) : "永不过期"}
                              </span>
                            </div>
                          </div>

                          {!item.revoked_at && (
                            <Button
                              type="button"
                              variant="destructive"
                              size="xs"
                              disabled={revokingKeyId === item.id}
                              onClick={() => handleRevokeApiKey(item)}
                              className="shrink-0"
                            >
                              {revokingKeyId === item.id ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Trash2 className="h-3 w-3" />
                              )}
                              <span>吊销</span>
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ============================================================== */}
          {/* Tab 3: My External Shares                                      */}
          {/* ============================================================== */}
          {activeTab === "shares" && (
            <div className="space-y-3 py-0.5">
              {sharesError && (
                <div className="flex items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>{sharesError}</span>
                </div>
              )}

              <div className="flex items-center justify-between">
                <div className="text-xs text-muted-foreground">
                  集中查看与管理你创建的全部分享链接（共 {myShares.length} 条）
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={loadShares}
                  disabled={loadingShares}
                >
                  <RefreshCw
                    className={cn("h-3 w-3", loadingShares && "animate-spin text-primary")}
                  />
                  <span>刷新</span>
                </Button>
              </div>

              {loadingShares && myShares.length === 0 ? (
                <div className="flex items-center justify-center gap-2 rounded-xl border border-border/70 py-10 text-xs text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  <span>正在加载我的分享列表...</span>
                </div>
              ) : myShares.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border py-10 text-center space-y-1.5">
                  <Link2 className="mx-auto h-5 w-5 text-muted-foreground/60" />
                  <p className="text-xs font-medium text-foreground">暂未创建任何外部分享</p>
                  <p className="text-[11px] text-muted-foreground">
                    打开任意已完成的文档后，点击顶栏「分享」按钮即可生成只读链接
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {myShares.map((share) => {
                    const st = getShareStatus(share);
                    const url = buildShareUrl(share.token);
                    return (
                      <div
                        key={share.id}
                        className={cn(
                          "rounded-xl border border-border bg-card p-3 space-y-2",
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
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                              <span className="truncate max-w-[200px]" title={share.filename}>
                                文档：{share.filename}
                              </span>
                              <span className="inline-flex items-center gap-1">
                                <Eye className="h-3 w-3" />
                                <span>{share.view_count} 次浏览</span>
                              </span>
                              <span>
                                过期：{share.expires_at ? formatDateTime(share.expires_at) : "永久有效"}
                              </span>
                            </div>
                          </div>

                          {st.usable && (
                            <div className="flex items-center gap-1 shrink-0">
                              <Button
                                type="button"
                                variant="secondary"
                                size="xs"
                                onClick={() => handleCopyShareUrl(share)}
                              >
                                {copiedShareId === share.id ? (
                                  <Check className="h-3 w-3 text-success" />
                                ) : (
                                  <Copy className="h-3 w-3" />
                                )}
                                <span>{copiedShareId === share.id ? "已复制" : "复制链接"}</span>
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                title="新窗口打开预览"
                                onClick={() => window.open(url, "_blank", "noopener,noreferrer")}
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </Button>
                              <Button
                                type="button"
                                variant="destructive"
                                size="xs"
                                disabled={revokingShareId === share.id}
                                onClick={() => handleRevokeMyShare(share)}
                              >
                                {revokingShareId === share.id ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Trash2 className="h-3 w-3" />
                                )}
                                <span>撤销</span>
                              </Button>
                            </div>
                          )}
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
          )}
        </div>

        <DialogFooter className="flex-row items-center justify-between sm:justify-between pt-3 border-t border-border shrink-0">
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onClick={() => {
              onClose();
              onLogout();
            }}
          >
            <LogOut className="h-3.5 w-3.5" />
            <span>退出登录</span>
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

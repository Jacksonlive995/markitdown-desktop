import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Eye,
  EyeOff,
  HardDrive,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldCheck,
  User,
  Zap,
} from "lucide-react";
import { changePassword, fetchCurrentUser, updateCurrentUser } from "../api";
import type { ServerConfig, UserPublic } from "../types";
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

interface AccountModalProps {
  open: boolean;
  config: ServerConfig;
  user: UserPublic;
  onUserUpdated: (user: UserPublic) => void;
  onLogout: () => void;
  onClose: () => void;
}

export function getUserInitials(user: Pick<UserPublic, "display_name" | "username">): string {
  const source = (user.display_name || user.username || "U").trim();
  if (!source) return "U";
  // CJK characters: take first character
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

export function AccountModal({
  open,
  config,
  user,
  onUserUpdated,
  onLogout,
  onClose,
}: AccountModalProps) {
  const [activeTab, setActiveTab] = useState<"profile" | "security">("profile");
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

  useEffect(() => {
    if (open) {
      setDisplayName(user.display_name);
      setProfileError(null);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPasswordError(null);
      setPasswordSuccess(false);
    }
  }, [open, user.display_name]);

  const storageQuotaBytes = Math.max(1, user.storage_quota_mb) * 1024 * 1024;
  const storagePct = Math.min(100, Math.round((user.storage_used_bytes / storageQuotaBytes) * 100));
  const dailyTaskPct =
    user.daily_task_limit > 0
      ? Math.min(100, Math.round((user.today_task_count / user.daily_task_limit) * 100))
      : 0;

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

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>个人账户与安全设置</DialogTitle>
          <DialogDescription>
            管理你的显示名称、登录密码以及当前工作空间存储与转换额度
          </DialogDescription>
        </DialogHeader>

        {/* User Identity & Quota Summary Card */}
        <div className="rounded-2xl border border-border bg-muted/35 p-4 space-y-3.5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-primary to-[#5856d6] text-sm font-bold text-white shadow-xs">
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
              title="刷新配额信息"
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", refreshingProfile && "animate-spin text-primary")}
              />
            </Button>
          </div>

          {/* Quotas */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="rounded-xl border border-border/80 bg-card p-2.5 space-y-1.5">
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

            <div className="rounded-xl border border-border/80 bg-card p-2.5 space-y-1.5">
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
        </div>

        {/* Segmented Tabs */}
        <div className="grid grid-cols-2 rounded-xl bg-secondary p-1 text-xs">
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
            <span>基本资料</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("security")}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition-all",
              activeTab === "security"
                ? "bg-card text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span>修改密码</span>
          </button>
        </div>

        {/* Tab 1: Profile */}
        {activeTab === "profile" && (
          <form onSubmit={handleSaveProfile} className="space-y-4 py-1">
            {profileError && (
              <div className="flex items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>{profileError}</span>
              </div>
            )}

            <div className="space-y-1.5">
              <label
                htmlFor="account-display-name"
                className="text-xs font-semibold text-muted-foreground"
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
        )}

        {/* Tab 2: Change Password */}
        {activeTab === "security" && (
          <form onSubmit={handleChangePassword} className="space-y-3.5 py-1">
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
                className="text-xs font-semibold text-muted-foreground"
              >
                当前密码
              </label>
              <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-1.5 focus-within:border-primary">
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
                  className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                />
                <button
                  type="button"
                  onClick={() => setShowPasswords((v) => !v)}
                  className="text-muted-foreground hover:text-foreground"
                  aria-label={showPasswords ? "隐藏密码" : "显示密码"}
                >
                  {showPasswords ? (
                    <EyeOff className="h-3.5 w-3.5" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label
                  htmlFor="account-new-pwd"
                  className="text-xs font-semibold text-muted-foreground"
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
                  className="text-xs font-semibold text-muted-foreground"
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
                修改密码后将自动吊销所有旧会话的刷新令牌
              </span>
              <Button
                type="submit"
                size="sm"
                disabled={savingPassword || !currentPassword || !newPassword || !confirmPassword}
              >
                {savingPassword ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <span>更新密码</span>
                )}
              </Button>
            </div>
          </form>
        )}

        <DialogFooter className="flex-row items-center justify-between sm:justify-between pt-2 border-t border-border">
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

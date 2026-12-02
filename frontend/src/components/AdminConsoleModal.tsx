import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Edit3,
  Eye,
  EyeOff,
  FileText,
  HardDrive,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Save,
  ScrollText,
  Search,
  Settings2,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  User,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  createAdminUser,
  fetchAdminOverview,
  fetchAdminSettings,
  listAdminAuditLogs,
  listAdminUsers,
  resetAdminUserPassword,
  updateAdminSettings,
  updateAdminUser,
} from "../api";
import type {
  AdminOverview,
  AdminSettings,
  AdminSettingsUpdatePayload,
  AuditLogItem,
  ServerConfig,
  UserPublic,
  UserRole,
} from "../types";
import { formatBytes } from "../utils/markdown";
import { getUserInitials } from "./AccountModal";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";
import { cn } from "@/lib/utils";

type AdminTab = "overview" | "users" | "settings" | "audit";

interface AdminConsoleModalProps {
  open: boolean;
  config: ServerConfig;
  currentUser: UserPublic;
  onCurrentUserUpdated?: (user: UserPublic) => void;
  onSettingsUpdated?: () => void;
  onClose: () => void;
}

const USERS_PAGE_SIZE = 20;
const AUDIT_PAGE_SIZE = 20;

const AUDIT_ACTION_PRESETS = [
  { label: "全部", value: "" },
  { label: "认证", value: "auth." },
  { label: "任务", value: "task." },
  { label: "分享", value: "share." },
  { label: "API Key", value: "api_key." },
  { label: "管理操作", value: "admin." },
];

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
    second: "2-digit",
  });
}

function validatePassword(pwd: string): string | null {
  if (pwd.length < 8 || pwd.length > 128) {
    return "密码长度需在 8 至 128 个字符之间";
  }
  if (!/[a-zA-Z]/.test(pwd) || !/\d/.test(pwd)) {
    return "密码必须同时包含至少 1 个英文字母和 1 个数字";
  }
  return null;
}

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function getStatusCodeVariant(code: number): "success" | "warning" | "destructive" | "secondary" {
  if (code >= 200 && code < 300) return "success";
  if (code >= 400 && code < 500) return "warning";
  if (code >= 500) return "destructive";
  return "secondary";
}

export function AdminConsoleModal({
  open,
  config,
  currentUser,
  onCurrentUserUpdated,
  onSettingsUpdated,
  onClose,
}: AdminConsoleModalProps) {
  const [activeTab, setActiveTab] = useState<AdminTab>("overview");

  // ------------------------------------------------------------------
  // Tab 1: Overview state
  // ------------------------------------------------------------------
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);

  // ------------------------------------------------------------------
  // Tab 2: Users state
  // ------------------------------------------------------------------
  const [users, setUsers] = useState<UserPublic[]>([]);
  const [usersTotal, setUsersTotal] = useState(0);
  const [usersOffset, setUsersOffset] = useState(0);
  const [userQuery, setUserQuery] = useState("");
  const [userRoleFilter, setUserRoleFilter] = useState<"" | UserRole>("");
  const [userActiveFilter, setUserActiveFilter] = useState<"all" | "active" | "disabled">("all");
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [usersError, setUsersError] = useState<string | null>(null);

  // Create user form state
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [createUsername, setCreateUsername] = useState("");
  const [createEmail, setCreateEmail] = useState("");
  const [createDisplayName, setCreateDisplayName] = useState("");
  const [createPassword, setCreatePassword] = useState("");
  const [showCreatePassword, setShowCreatePassword] = useState(false);
  const [createRole, setCreateRole] = useState<UserRole>("member");
  const [createQuotaMb, setCreateQuotaMb] = useState("1024");
  const [createDailyLimit, setCreateDailyLimit] = useState("200");
  const [creatingUser, setCreatingUser] = useState(false);
  const [createUserError, setCreateUserError] = useState<string | null>(null);

  // Edit user state
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [editDisplayName, setEditDisplayName] = useState("");
  const [editRole, setEditRole] = useState<UserRole>("member");
  const [editIsActive, setEditIsActive] = useState(true);
  const [editQuotaMb, setEditQuotaMb] = useState("1024");
  const [editDailyLimit, setEditDailyLimit] = useState("200");
  const [savingUserEdit, setSavingUserEdit] = useState(false);

  // Reset password state
  const [resettingUserId, setResettingUserId] = useState<string | null>(null);
  const [resetNewPassword, setResetNewPassword] = useState("");
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [savingPasswordReset, setSavingPasswordReset] = useState(false);

  // ------------------------------------------------------------------
  // Tab 3: System & Global VLM Settings state
  // ------------------------------------------------------------------
  const [settingsData, setSettingsData] = useState<AdminSettings | null>(null);
  const [loadingSettings, setLoadingSettings] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [allowRegistration, setAllowRegistration] = useState(true);
  const [defaultQuotaMb, setDefaultQuotaMb] = useState("1024");
  const [defaultDailyLimit, setDefaultDailyLimit] = useState("200");
  const [vlmEnabled, setVlmEnabled] = useState(false);
  const [vlmBaseUrl, setVlmBaseUrl] = useState("");
  const [vlmModel, setVlmModel] = useState("");
  const [vlmPrompt, setVlmPrompt] = useState("");
  const [vlmApiKeyInput, setVlmApiKeyInput] = useState("");
  const [showVlmApiKey, setShowVlmApiKey] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [clearingVlmKey, setClearingVlmKey] = useState(false);

  // ------------------------------------------------------------------
  // Tab 4: Audit Logs state
  // ------------------------------------------------------------------
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditOffset, setAuditOffset] = useState(0);
  const [auditActionFilter, setAuditActionFilter] = useState("");
  const [auditUserIdFilter, setAuditUserIdFilter] = useState("");
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);

  const debouncedUserQuery = useDebouncedValue(userQuery, 220);
  const debouncedAuditAction = useDebouncedValue(auditActionFilter, 220);
  const debouncedAuditUserId = useDebouncedValue(auditUserIdFilter, 220);

  const loadOverview = useCallback(async () => {
    setLoadingOverview(true);
    setOverviewError(null);
    try {
      const data = await fetchAdminOverview(config);
      setOverview(data);
    } catch (err) {
      setOverviewError(err instanceof Error ? err.message : "加载系统总览失败");
    } finally {
      setLoadingOverview(false);
    }
  }, [config]);

  const loadUsers = useCallback(
    async (offsetOverride?: number) => {
      const targetOffset = offsetOverride ?? usersOffset;
      setLoadingUsers(true);
      setUsersError(null);
      try {
        const res = await listAdminUsers(config, {
          q: debouncedUserQuery.trim() || undefined,
          role: userRoleFilter || undefined,
          is_active:
            userActiveFilter === "all" ? undefined : userActiveFilter === "active",
          limit: USERS_PAGE_SIZE,
          offset: targetOffset,
        });
        setUsers(res.users);
        setUsersTotal(res.total);
      } catch (err) {
        setUsersError(err instanceof Error ? err.message : "加载用户列表失败");
      } finally {
        setLoadingUsers(false);
      }
    },
    [config, debouncedUserQuery, userRoleFilter, userActiveFilter, usersOffset],
  );

  const hydrateSettingsForm = (s: AdminSettings) => {
    setSettingsData(s);
    setAllowRegistration(s.allow_registration);
    setDefaultQuotaMb(String(s.default_user_storage_quota_mb));
    setDefaultDailyLimit(String(s.default_user_daily_task_limit));
    setVlmEnabled(s.vlm_enabled);
    setVlmBaseUrl(s.vlm_base_url || "");
    setVlmModel(s.vlm_model || "");
    setVlmPrompt(s.vlm_prompt || "");
    setVlmApiKeyInput("");
  };

  const loadSettings = useCallback(async () => {
    setLoadingSettings(true);
    setSettingsError(null);
    try {
      const s = await fetchAdminSettings(config);
      hydrateSettingsForm(s);
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : "加载系统设置失败");
    } finally {
      setLoadingSettings(false);
    }
  }, [config]);

  const loadAuditLogs = useCallback(
    async (offsetOverride?: number) => {
      const targetOffset = offsetOverride ?? auditOffset;
      setLoadingAudit(true);
      setAuditError(null);
      try {
        const res = await listAdminAuditLogs(config, {
          action: debouncedAuditAction.trim() || undefined,
          user_id: debouncedAuditUserId.trim() || undefined,
          limit: AUDIT_PAGE_SIZE,
          offset: targetOffset,
        });
        setAuditLogs(res.logs);
        setAuditTotal(res.total);
      } catch (err) {
        setAuditError(err instanceof Error ? err.message : "加载审计日志失败");
      } finally {
        setLoadingAudit(false);
      }
    },
    [config, debouncedAuditAction, debouncedAuditUserId, auditOffset],
  );

  useEffect(() => {
    if (!open) {
      setEditingUserId(null);
      setResettingUserId(null);
      setResetNewPassword("");
      setCreatePassword("");
      setVlmApiKeyInput("");
      return;
    }
    if (activeTab === "overview") {
      loadOverview();
    } else if (activeTab === "users") {
      loadUsers();
    } else if (activeTab === "settings") {
      loadSettings();
    } else if (activeTab === "audit") {
      loadAuditLogs();
    }
  }, [open, activeTab, loadOverview, loadUsers, loadSettings, loadAuditLogs]);

  // ------------------------------------------------------------------
  // User Management Handlers
  // ------------------------------------------------------------------
  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateUserError(null);

    if (!createUsername.trim() || !createEmail.trim()) {
      setCreateUserError("用户名与邮箱为必填项");
      return;
    }
    const pwdErr = validatePassword(createPassword);
    if (pwdErr) {
      setCreateUserError(pwdErr);
      return;
    }
    const quotaMb = Number(createQuotaMb);
    const dailyLimit = Number(createDailyLimit);
    if (!Number.isFinite(quotaMb) || quotaMb < 1) {
      setCreateUserError("存储配额必须为大于等于 1 的整数 (MB)");
      return;
    }
    if (!Number.isFinite(dailyLimit) || dailyLimit < 1) {
      setCreateUserError("每日任务上限必须为大于等于 1 的整数");
      return;
    }

    setCreatingUser(true);
    try {
      const created = await createAdminUser(config, {
        username: createUsername.trim(),
        email: createEmail.trim(),
        password: createPassword,
        display_name: createDisplayName.trim() || undefined,
        role: createRole,
        storage_quota_mb: Math.round(quotaMb),
        daily_task_limit: Math.round(dailyLimit),
      });
      toast.success(`已成功开通账号「${created.display_name} (@${created.username})」`);
      setCreateUsername("");
      setCreateEmail("");
      setCreateDisplayName("");
      setCreatePassword("");
      setCreateRole("member");
      setShowCreateUser(false);
      setUsersOffset(0);
      loadUsers(0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "创建用户失败";
      setCreateUserError(msg);
      toast.error(msg);
    } finally {
      setCreatingUser(false);
    }
  };

  const openEditUser = (u: UserPublic) => {
    setResettingUserId(null);
    setResetNewPassword("");
    setEditingUserId(u.id);
    setEditDisplayName(u.display_name);
    setEditRole(u.role);
    setEditIsActive(u.is_active);
    setEditQuotaMb(String(u.storage_quota_mb));
    setEditDailyLimit(String(u.daily_task_limit));
  };

  const handleSaveUserEdit = async (u: UserPublic) => {
    const quotaMb = Number(editQuotaMb);
    const dailyLimit = Number(editDailyLimit);
    if (!editDisplayName.trim()) {
      toast.error("显示名称不能为空");
      return;
    }
    if (!Number.isFinite(quotaMb) || quotaMb < 1) {
      toast.error("存储配额必须 >= 1 MB");
      return;
    }
    if (!Number.isFinite(dailyLimit) || dailyLimit < 1) {
      toast.error("每日任务上限必须 >= 1");
      return;
    }
    if (u.id === currentUser.id && !editIsActive) {
      toast.error("防自锁保护：不能停用当前登录的管理员账号");
      return;
    }

    setSavingUserEdit(true);
    try {
      const updated = await updateAdminUser(config, u.id, {
        display_name: editDisplayName.trim(),
        role: editRole,
        is_active: editIsActive,
        storage_quota_mb: Math.round(quotaMb),
        daily_task_limit: Math.round(dailyLimit),
      });
      setUsers((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      if (updated.id === currentUser.id) {
        onCurrentUserUpdated?.(updated);
      }
      setEditingUserId(null);
      toast.success(
        !updated.is_active && u.is_active
          ? `已停用「${updated.display_name}」并吊销其全部会话与 API Key`
          : `已更新「${updated.display_name}」的权限与配额`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新用户失败");
    } finally {
      setSavingUserEdit(false);
    }
  };

  const openResetPassword = (u: UserPublic) => {
    setEditingUserId(null);
    setResettingUserId(u.id);
    setResetNewPassword("");
    setShowResetPassword(false);
  };

  const handleConfirmResetPassword = async (u: UserPublic) => {
    const pwdErr = validatePassword(resetNewPassword);
    if (pwdErr) {
      toast.error(pwdErr);
      return;
    }
    setSavingPasswordReset(true);
    try {
      await resetAdminUserPassword(config, u.id, resetNewPassword);
      setResettingUserId(null);
      setResetNewPassword("");
      toast.success(`已重置「${u.display_name}」的密码，该用户旧会话已全部失效`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重置密码失败");
    } finally {
      setSavingPasswordReset(false);
    }
  };

  // ------------------------------------------------------------------
  // System & Global VLM Settings Handlers
  // ------------------------------------------------------------------
  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSettingsError(null);

    const quotaMb = Number(defaultQuotaMb);
    const dailyLimit = Number(defaultDailyLimit);
    if (!Number.isFinite(quotaMb) || quotaMb < 1) {
      setSettingsError("新用户默认存储配额必须 >= 1 MB");
      return;
    }
    if (!Number.isFinite(dailyLimit) || dailyLimit < 1) {
      setSettingsError("新用户默认每日任务上限必须 >= 1");
      return;
    }

    const payload: AdminSettingsUpdatePayload = {
      allow_registration: allowRegistration,
      default_user_storage_quota_mb: Math.round(quotaMb),
      default_user_daily_task_limit: Math.round(dailyLimit),
      vlm_enabled: vlmEnabled,
      vlm_base_url: vlmBaseUrl.trim(),
      vlm_model: vlmModel.trim(),
      vlm_prompt: vlmPrompt.trim(),
    };

    const trimmedKey = vlmApiKeyInput.trim();
    if (trimmedKey === "__CLEAR__") {
      setSettingsError("如需清除托管密钥，请点击右侧专用「清除托管密钥」按钮");
      return;
    }
    if (trimmedKey) {
      payload.vlm_api_key = trimmedKey;
    }

    setSavingSettings(true);
    try {
      const updated = await updateAdminSettings(config, payload);
      hydrateSettingsForm(updated);
      onSettingsUpdated?.();
      toast.success("系统与全局 VLM 配置已保存并加密生效");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存系统设置失败";
      setSettingsError(msg);
      toast.error(msg);
    } finally {
      setSavingSettings(false);
    }
  };

  const handleClearManagedVlmKey = async () => {
    if (savingSettings || clearingVlmKey) return;
    setClearingVlmKey(true);
    setSettingsError(null);
    try {
      const updated = await updateAdminSettings(config, { vlm_api_key: "__CLEAR__" });
      hydrateSettingsForm(updated);
      onSettingsUpdated?.();
      toast.success("已清除服务端加密托管的全局 VLM 密钥");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "清除托管密钥失败";
      setSettingsError(msg);
      toast.error(msg);
    } finally {
      setClearingVlmKey(false);
    }
  };

  // Storage percentage for overview
  const totalStoragePct =
    overview && overview.storage.quota_bytes > 0
      ? Math.min(100, Math.round((overview.storage.used_bytes / overview.storage.quota_bytes) * 100))
      : 0;

  const usersPage = Math.floor(usersOffset / USERS_PAGE_SIZE) + 1;
  const usersTotalPages = Math.max(1, Math.ceil(usersTotal / USERS_PAGE_SIZE));

  const auditPage = Math.floor(auditOffset / AUDIT_PAGE_SIZE) + 1;
  const auditTotalPages = Math.max(1, Math.ceil(auditTotal / AUDIT_PAGE_SIZE));

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-5xl w-[calc(100%-24px)] h-[88vh] flex flex-col overflow-hidden p-0 gap-0">
        {/* Top Modal Header + 4-Tab Bar */}
        <div className="shrink-0 border-b border-border bg-toolbar/60 px-5 pt-4 pb-3 space-y-3">
          <DialogHeader className="pr-8">
            <DialogTitle className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/14 text-primary">
                <ShieldCheck className="h-4 w-4" />
              </span>
              <span>企业管理员控制台</span>
              <Badge variant="default" className="text-[10.5px]">
                RBAC Admin
              </Badge>
            </DialogTitle>
            <DialogDescription>
              全局运行态观测、多租户账号与配额治理、服务端加密托管 VLM 配置与全站安全审计日志
            </DialogDescription>
          </DialogHeader>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 rounded-xl bg-secondary p-1 text-xs">
            {(
              [
                ["overview", "系统总览", Activity],
                ["users", "用户与配额", Users],
                ["settings", "系统与全局 VLM", Settings2],
                ["audit", "审计日志", ScrollText],
              ] as const
            ).map(([key, label, Icon]) => (
              <button
                key={key}
                type="button"
                onClick={() => setActiveTab(key)}
                className={cn(
                  "inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition-all",
                  activeTab === key
                    ? "bg-card text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {/* ============================================================ */}
          {/* Tab 1: System Overview                                       */}
          {/* ============================================================ */}
          {activeTab === "overview" && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-muted-foreground">
                  实时集群与租户指标
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  onClick={loadOverview}
                  disabled={loadingOverview}
                >
                  <RefreshCw
                    className={cn("h-3 w-3", loadingOverview && "animate-spin text-primary")}
                  />
                  <span>刷新指标</span>
                </Button>
              </div>

              {overviewError && (
                <div className="flex items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>{overviewError}</span>
                </div>
              )}

              {loadingOverview && !overview ? (
                <div className="flex items-center justify-center gap-2 py-16 text-xs text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  <span>正在加载全站统计总览...</span>
                </div>
              ) : overview ? (
                <>
                  {/* KPI Cards */}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="rounded-2xl border border-border bg-card p-4 space-y-2 shadow-2xs">
                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span>企业用户</span>
                        <Users className="h-4 w-4 text-primary" />
                      </div>
                      <div className="text-2xl font-bold tracking-tight text-foreground">
                        {overview.users.total.toLocaleString()}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                        <span className="text-success font-medium">
                          活跃 {overview.users.active}
                        </span>
                        <span>·</span>
                        <span>管理员 {overview.users.admins}</span>
                      </div>
                    </div>

                    <div className="rounded-2xl border border-border bg-card p-4 space-y-2 shadow-2xs">
                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span>文档转换任务</span>
                        <FileText className="h-4 w-4 text-primary" />
                      </div>
                      <div className="text-2xl font-bold tracking-tight text-foreground">
                        {overview.tasks.total.toLocaleString()}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span className="text-success font-medium">
                          完成 {overview.tasks.completed}
                        </span>
                        <span>·</span>
                        <span className={overview.tasks.failed > 0 ? "text-destructive" : ""}>
                          失败 {overview.tasks.failed}
                        </span>
                        <span>·</span>
                        <span>今日 {overview.tasks.today}</span>
                      </div>
                    </div>

                    <div className="rounded-2xl border border-border bg-card p-4 space-y-2 shadow-2xs">
                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span>活跃外部分享</span>
                        <Share2 className="h-4 w-4 text-primary" />
                      </div>
                      <div className="text-2xl font-bold tracking-tight text-foreground">
                        {overview.shares.active.toLocaleString()}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        当前生效且未过期的公开只读链接
                      </div>
                    </div>

                    <div className="rounded-2xl border border-border bg-card p-4 space-y-2 shadow-2xs">
                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span>活跃 API Key</span>
                        <KeyRound className="h-4 w-4 text-primary" />
                      </div>
                      <div className="text-2xl font-bold tracking-tight text-foreground">
                        {overview.api_keys.active.toLocaleString()}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        进行中解析任务：{overview.tasks.active} 个
                      </div>
                    </div>
                  </div>

                  {/* Global Storage Quota Bar */}
                  <div className="rounded-2xl border border-border bg-card p-4 space-y-2.5 shadow-2xs">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                        <HardDrive className="h-4 w-4 text-primary" />
                        <span>全站存储配额占用</span>
                      </span>
                      <span className="font-mono text-foreground">
                        {formatBytes(overview.storage.used_bytes)} /{" "}
                        {formatBytes(overview.storage.quota_bytes)} ({totalStoragePct}%)
                      </span>
                    </div>
                    <div className="h-2.5 w-full overflow-hidden rounded-full bg-secondary">
                      <div
                        style={{
                          width: `${Math.max(overview.storage.used_bytes > 0 ? 2 : 0, totalStoragePct)}%`,
                        }}
                        className={cn(
                          "h-full rounded-full transition-all duration-300",
                          totalStoragePct >= 90
                            ? "bg-destructive"
                            : totalStoragePct >= 75
                              ? "bg-warning"
                              : "bg-primary",
                        )}
                      />
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      总配额为所有企业用户已分配存储限额之和
                    </div>
                  </div>

                  {/* Dual Engine & System Runtime Status */}
                  <div className="rounded-2xl border border-border bg-card p-4 space-y-3 shadow-2xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <Cpu className="h-4 w-4 text-primary" />
                        <span>系统与双引擎运行状态</span>
                      </span>
                      <div className="flex items-center gap-1.5">
                        <Badge variant="secondary">v{overview.system.version}</Badge>
                        <Badge variant="default">{overview.system.deployment_mode}</Badge>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <div className="flex items-center justify-between rounded-xl border border-border/80 bg-muted/25 px-3.5 py-2.5">
                        <div>
                          <div className="text-xs font-semibold text-foreground">
                            MarkItDown 引擎
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            高速通用文档与 Office / HTML 解析
                          </div>
                        </div>
                        <Badge variant={overview.system.engines.markitdown ? "success" : "destructive"}>
                          {overview.system.engines.markitdown ? "就绪" : "不可用"}
                        </Badge>
                      </div>

                      <div className="flex items-center justify-between rounded-xl border border-border/80 bg-muted/25 px-3.5 py-2.5">
                        <div>
                          <div className="text-xs font-semibold text-foreground">Docling 引擎</div>
                          <div className="text-[11px] text-muted-foreground">
                            深度 PDF 版面分析、表格与公式识别
                          </div>
                        </div>
                        <Badge variant={overview.system.engines.docling ? "success" : "warning"}>
                          {overview.system.engines.docling ? "就绪" : "未安装 / 未启用"}
                        </Badge>
                      </div>
                    </div>
                  </div>
                </>
              ) : null}
            </div>
          )}

          {/* ============================================================ */}
          {/* Tab 2: Users & Quotas                                        */}
          {/* ============================================================ */}
          {activeTab === "users" && (
            <div className="space-y-4">
              {/* Filter Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
                  <div className="relative flex-1 min-w-[180px] max-w-xs">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <input
                      type="text"
                      value={userQuery}
                      onChange={(e) => {
                        setUserQuery(e.target.value);
                        setUsersOffset(0);
                      }}
                      placeholder="搜索用户名、邮箱或显示名..."
                      className="h-8 w-full rounded-lg border border-border bg-background pl-8 pr-3 text-xs text-foreground outline-none focus:border-primary"
                    />
                  </div>

                  <select
                    value={userRoleFilter}
                    onChange={(e) => {
                      setUserRoleFilter(e.target.value as "" | UserRole);
                      setUsersOffset(0);
                    }}
                    className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary"
                  >
                    <option value="">全部角色</option>
                    <option value="admin">仅管理员</option>
                    <option value="member">仅成员</option>
                  </select>

                  <select
                    value={userActiveFilter}
                    onChange={(e) => {
                      setUserActiveFilter(e.target.value as "all" | "active" | "disabled");
                      setUsersOffset(0);
                    }}
                    className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary"
                  >
                    <option value="all">全部状态</option>
                    <option value="active">已启用</option>
                    <option value="disabled">已停用</option>
                  </select>
                </div>

                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => loadUsers()}
                    disabled={loadingUsers}
                  >
                    <RefreshCw
                      className={cn("h-3.5 w-3.5", loadingUsers && "animate-spin text-primary")}
                    />
                    <span>刷新</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      setShowCreateUser((v) => !v);
                      setCreateUserError(null);
                    }}
                  >
                    {showCreateUser ? (
                      <>
                        <X className="h-3.5 w-3.5" />
                        <span>收起表单</span>
                      </>
                    ) : (
                      <>
                        <UserPlus className="h-3.5 w-3.5" />
                        <span>开通新账号</span>
                      </>
                    )}
                  </Button>
                </div>
              </div>

              {/* Create New User Collapsible Panel */}
              {showCreateUser && (
                <form
                  onSubmit={handleCreateUser}
                  className="rounded-2xl border border-primary/30 bg-primary/5 p-4 space-y-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <Plus className="h-3.5 w-3.5 text-primary" />
                      <span>管理员直接开通新账号</span>
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      不受公开注册开关限制，立即生效
                    </span>
                  </div>

                  {createUserError && (
                    <div className="flex items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                      <span>{createUserError}</span>
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">
                        用户名 *
                      </label>
                      <input
                        type="text"
                        value={createUsername}
                        onChange={(e) => setCreateUsername(e.target.value)}
                        placeholder="alice_wang"
                        className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">
                        邮箱 *
                      </label>
                      <input
                        type="email"
                        value={createEmail}
                        onChange={(e) => setCreateEmail(e.target.value)}
                        placeholder="alice@company.com"
                        className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">
                        显示名称
                      </label>
                      <input
                        type="text"
                        value={createDisplayName}
                        onChange={(e) => setCreateDisplayName(e.target.value)}
                        placeholder="默认同用户名"
                        className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-4">
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">
                        初始密码 *
                      </label>
                      <div className="flex items-center rounded-lg border border-border bg-background px-2.5 focus-within:border-primary">
                        <input
                          type={showCreatePassword ? "text" : "password"}
                          value={createPassword}
                          onChange={(e) => setCreatePassword(e.target.value)}
                          placeholder="8位以上含字母数字"
                          className="h-8 w-full bg-transparent text-xs outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => setShowCreatePassword((v) => !v)}
                          className="text-muted-foreground hover:text-foreground"
                        >
                          {showCreatePassword ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">角色</label>
                      <select
                        value={createRole}
                        onChange={(e) => setCreateRole(e.target.value as UserRole)}
                        className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
                      >
                        <option value="member">普通成员 (member)</option>
                        <option value="admin">管理员 (admin)</option>
                      </select>
                    </div>

                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">
                        存储配额 (MB)
                      </label>
                      <input
                        type="number"
                        min={1}
                        value={createQuotaMb}
                        onChange={(e) => setCreateQuotaMb(e.target.value)}
                        className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
                      />
                    </div>

                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">
                        每日任务上限
                      </label>
                      <input
                        type="number"
                        min={1}
                        value={createDailyLimit}
                        onChange={(e) => setCreateDailyLimit(e.target.value)}
                        className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
                      />
                    </div>
                  </div>

                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setShowCreateUser(false)}
                    >
                      取消
                    </Button>
                    <Button type="submit" size="sm" disabled={creatingUser}>
                      {creatingUser ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <UserPlus className="h-3.5 w-3.5" />
                      )}
                      <span>确认开通</span>
                    </Button>
                  </div>
                </form>
              )}

              {usersError && (
                <div className="flex items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>{usersError}</span>
                </div>
              )}

              {/* Users List */}
              {loadingUsers && users.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-14 text-xs text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  <span>正在加载企业用户列表...</span>
                </div>
              ) : users.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border py-12 text-center text-xs text-muted-foreground">
                  未找到符合筛选条件的用户
                </div>
              ) : (
                <div className="space-y-2">
                  {users.map((u) => {
                    const isSelf = u.id === currentUser.id;
                    const isEditing = editingUserId === u.id;
                    const isResetting = resettingUserId === u.id;
                    const uQuotaBytes = Math.max(1, u.storage_quota_mb) * 1024 * 1024;
                    const uPct = Math.min(
                      100,
                      Math.round((u.storage_used_bytes / uQuotaBytes) * 100),
                    );

                    return (
                      <div
                        key={u.id}
                        className={cn(
                          "rounded-xl border border-border bg-card p-3.5 space-y-3 transition-colors",
                          !u.is_active && "opacity-75 bg-muted/20",
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex items-center gap-3 min-w-0">
                            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-primary to-[#5856d6] text-xs font-bold text-white">
                              {getUserInitials(u)}
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="truncate text-xs font-semibold text-foreground">
                                  {u.display_name}
                                </span>
                                <Badge variant={u.role === "admin" ? "default" : "secondary"}>
                                  {u.role === "admin" ? (
                                    <>
                                      <ShieldCheck className="h-2.5 w-2.5" />
                                      管理员
                                    </>
                                  ) : (
                                    <>
                                      <User className="h-2.5 w-2.5" />
                                      成员
                                    </>
                                  )}
                                </Badge>
                                <Badge variant={u.is_active ? "success" : "destructive"}>
                                  {u.is_active ? "启用" : "已停用"}
                                </Badge>
                                {isSelf && <Badge variant="outline">当前账号</Badge>}
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 text-[11px] text-muted-foreground">
                                <span>@{u.username}</span>
                                <span>·</span>
                                <span>{u.email}</span>
                                <span>·</span>
                                <span>最近登录：{formatDateTime(u.last_login_at)}</span>
                              </div>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-3">
                            <div className="text-right text-[11px]">
                              <div className="font-mono text-foreground">
                                {formatBytes(u.storage_used_bytes)} / {u.storage_quota_mb} MB (
                                {uPct}%)
                              </div>
                              <div className="text-muted-foreground">
                                今日：{u.today_task_count} / {u.daily_task_limit} 次
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5">
                              <Button
                                type="button"
                                variant={isEditing ? "default" : "secondary"}
                                size="xs"
                                onClick={() =>
                                  isEditing ? setEditingUserId(null) : openEditUser(u)
                                }
                              >
                                <Edit3 className="h-3 w-3" />
                                <span>{isEditing ? "取消编辑" : "编辑"}</span>
                              </Button>
                              <Button
                                type="button"
                                variant={isResetting ? "default" : "secondary"}
                                size="xs"
                                onClick={() =>
                                  isResetting ? setResettingUserId(null) : openResetPassword(u)
                                }
                              >
                                <Lock className="h-3 w-3" />
                                <span>重置密码</span>
                              </Button>
                            </div>
                          </div>
                        </div>

                        {/* Inline Edit Form */}
                        {isEditing && (
                          <div className="rounded-xl border border-border bg-muted/30 p-3 space-y-3">
                            {isSelf && (
                              <div className="flex items-center gap-1.5 rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-[11px] text-foreground">
                                <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warning" />
                                <span>
                                  防自锁保护：当前管理员不可停用自身账号，且不可降级系统中最后一个活跃管理员。
                                </span>
                              </div>
                            )}

                            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-5">
                              <div className="space-y-1">
                                <label className="text-[11px] font-medium text-muted-foreground">
                                  显示名称
                                </label>
                                <input
                                  type="text"
                                  value={editDisplayName}
                                  onChange={(e) => setEditDisplayName(e.target.value)}
                                  className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-[11px] font-medium text-muted-foreground">
                                  角色
                                </label>
                                <select
                                  value={editRole}
                                  onChange={(e) => setEditRole(e.target.value as UserRole)}
                                  className="h-8 w-full rounded-lg border border-border bg-background px-2 text-xs outline-none focus:border-primary"
                                >
                                  <option value="member">成员 (member)</option>
                                  <option value="admin">管理员 (admin)</option>
                                </select>
                              </div>

                              <div className="space-y-1">
                                <label className="text-[11px] font-medium text-muted-foreground">
                                  账号状态
                                </label>
                                <select
                                  value={editIsActive ? "active" : "disabled"}
                                  disabled={isSelf}
                                  onChange={(e) => setEditIsActive(e.target.value === "active")}
                                  className="h-8 w-full rounded-lg border border-border bg-background px-2 text-xs outline-none focus:border-primary disabled:opacity-55"
                                >
                                  <option value="active">启用</option>
                                  <option value="disabled">停用（吊销全部凭证）</option>
                                </select>
                              </div>

                              <div className="space-y-1">
                                <label className="text-[11px] font-medium text-muted-foreground">
                                  存储配额 (MB)
                                </label>
                                <input
                                  type="number"
                                  min={1}
                                  value={editQuotaMb}
                                  onChange={(e) => setEditQuotaMb(e.target.value)}
                                  className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-[11px] font-medium text-muted-foreground">
                                  每日任务上限
                                </label>
                                <input
                                  type="number"
                                  min={1}
                                  value={editDailyLimit}
                                  onChange={(e) => setEditDailyLimit(e.target.value)}
                                  className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
                                />
                              </div>
                            </div>

                            <div className="flex justify-end gap-2">
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                onClick={() => setEditingUserId(null)}
                              >
                                取消
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                disabled={savingUserEdit}
                                onClick={() => handleSaveUserEdit(u)}
                              >
                                {savingUserEdit ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Save className="h-3 w-3" />
                                )}
                                <span>保存修改</span>
                              </Button>
                            </div>
                          </div>
                        )}

                        {/* Inline Reset Password Form */}
                        {isResetting && (
                          <div className="rounded-xl border border-warning/30 bg-warning/8 p-3 space-y-2.5">
                            <div className="text-[11px] text-muted-foreground">
                              为「{u.display_name} (@{u.username})」设置新密码（8~128
                              位，含字母与数字）。重置后将立即吊销该用户所有历史登录 Refresh
                              Token。
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <div className="flex flex-1 min-w-[200px] items-center rounded-lg border border-border bg-background px-2.5 focus-within:border-primary">
                                <input
                                  type={showResetPassword ? "text" : "password"}
                                  value={resetNewPassword}
                                  onChange={(e) => setResetNewPassword(e.target.value)}
                                  placeholder="请输入新密码"
                                  className="h-8 w-full bg-transparent text-xs outline-none"
                                />
                                <button
                                  type="button"
                                  onClick={() => setShowResetPassword((v) => !v)}
                                  className="text-muted-foreground hover:text-foreground"
                                >
                                  {showResetPassword ? (
                                    <EyeOff className="h-3.5 w-3.5" />
                                  ) : (
                                    <Eye className="h-3.5 w-3.5" />
                                  )}
                                </button>
                              </div>
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                  setResettingUserId(null);
                                  setResetNewPassword("");
                                }}
                              >
                                取消
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                disabled={savingPasswordReset || !resetNewPassword}
                                onClick={() => handleConfirmResetPassword(u)}
                              >
                                {savingPasswordReset ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <CheckCircle2 className="h-3 w-3" />
                                )}
                                <span>确认重置密码</span>
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Users Pagination */}
              {usersTotal > USERS_PAGE_SIZE && (
                <div className="flex items-center justify-between border-t border-border pt-3 text-xs text-muted-foreground">
                  <span>
                    第 {usersPage} / {usersTotalPages} 页 · 共 {usersTotal} 位用户
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      disabled={usersOffset <= 0 || loadingUsers}
                      onClick={() => {
                        const next = Math.max(0, usersOffset - USERS_PAGE_SIZE);
                        setUsersOffset(next);
                        loadUsers(next);
                      }}
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                      <span>上一页</span>
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      disabled={usersOffset + USERS_PAGE_SIZE >= usersTotal || loadingUsers}
                      onClick={() => {
                        const next = usersOffset + USERS_PAGE_SIZE;
                        setUsersOffset(next);
                        loadUsers(next);
                      }}
                    >
                      <span>下一页</span>
                      <ChevronRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ============================================================ */}
          {/* Tab 3: System & Global Managed VLM Settings                  */}
          {/* ============================================================ */}
          {activeTab === "settings" && (
            <form onSubmit={handleSaveSettings} className="space-y-4">
              {settingsError && (
                <div className="flex items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>{settingsError}</span>
                </div>
              )}

              {loadingSettings && !settingsData ? (
                <div className="flex items-center justify-center gap-2 py-16 text-xs text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  <span>正在读取服务端加密系统配置...</span>
                </div>
              ) : (
                <>
                  {/* Registration & Default Quotas */}
                  <div className="rounded-2xl border border-border bg-card p-4 space-y-4 shadow-2xs">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h4 className="text-xs font-semibold text-foreground">
                          注册策略与新用户默认配额
                        </h4>
                        <p className="mt-0.5 text-[11px] text-muted-foreground">
                          配置即时同步至 <code className="font-mono">/api/health</code> 与后续新注册账号
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={loadSettings}
                        disabled={loadingSettings}
                      >
                        <RefreshCw
                          className={cn("h-3 w-3", loadingSettings && "animate-spin text-primary")}
                        />
                        <span>刷新</span>
                      </Button>
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/25 px-3.5 py-3">
                      <div className="space-y-0.5">
                        <div className="text-xs font-medium text-foreground">开放公开自助注册</div>
                        <div className="text-[11px] text-muted-foreground">
                          关闭后仅管理员可在「用户与配额」中直接开通新账号
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={allowRegistration}
                        onClick={() => setAllowRegistration((v) => !v)}
                        className={cn(
                          "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors",
                          allowRegistration ? "bg-primary" : "bg-secondary",
                        )}
                      >
                        <span
                          className={cn(
                            "inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform",
                            allowRegistration ? "translate-x-4.5" : "translate-x-0.5",
                          )}
                        />
                      </button>
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <label
                          htmlFor="admin-default-quota"
                          className="text-xs font-medium text-muted-foreground"
                        >
                          新用户默认存储配额 (MB)
                        </label>
                        <input
                          id="admin-default-quota"
                          type="number"
                          min={1}
                          value={defaultQuotaMb}
                          onChange={(e) => setDefaultQuotaMb(e.target.value)}
                          className="h-8.5 w-full rounded-lg border border-border bg-background px-3 text-xs text-foreground outline-none focus:border-primary"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="admin-default-daily-limit"
                          className="text-xs font-medium text-muted-foreground"
                        >
                          新用户默认每日任务上限（次/天）
                        </label>
                        <input
                          id="admin-default-daily-limit"
                          type="number"
                          min={1}
                          value={defaultDailyLimit}
                          onChange={(e) => setDefaultDailyLimit(e.target.value)}
                          className="h-8.5 w-full rounded-lg border border-border bg-background px-3 text-xs text-foreground outline-none focus:border-primary"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Global Server-Managed Encrypted VLM */}
                  <div className="rounded-2xl border border-border bg-card p-4 space-y-4 shadow-2xs">
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-0.5">
                        <h4 className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                          <Sparkles className="h-3.5 w-3.5 text-primary" />
                          <span>服务端加密托管全局 VLM (AI 视觉解析)</span>
                        </h4>
                        <p className="text-[11px] text-muted-foreground">
                          密钥经 Fernet 加密存储于服务端数据库，绝不向客户端回显明文；未自配 VLM
                          的成员可直接享用企业托管能力
                        </p>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={vlmEnabled}
                        onClick={() => setVlmEnabled((v) => !v)}
                        className={cn(
                          "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors",
                          vlmEnabled ? "bg-primary" : "bg-secondary",
                        )}
                      >
                        <span
                          className={cn(
                            "inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform",
                            vlmEnabled ? "translate-x-4.5" : "translate-x-0.5",
                          )}
                        />
                      </button>
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <label
                          htmlFor="admin-vlm-url"
                          className="text-xs font-medium text-muted-foreground"
                        >
                          OpenAI 兼容 API 端点 (Base URL)
                        </label>
                        <input
                          id="admin-vlm-url"
                          type="url"
                          value={vlmBaseUrl}
                          onChange={(e) => setVlmBaseUrl(e.target.value)}
                          placeholder="https://api.openai.com/v1"
                          className="h-8.5 w-full rounded-lg border border-border bg-background px-3 font-mono text-xs text-foreground outline-none focus:border-primary"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="admin-vlm-model"
                          className="text-xs font-medium text-muted-foreground"
                        >
                          默认多模态视觉模型
                        </label>
                        <input
                          id="admin-vlm-model"
                          type="text"
                          value={vlmModel}
                          onChange={(e) => setVlmModel(e.target.value)}
                          placeholder="gpt-4o-mini / qwen-vl-max"
                          className="h-8.5 w-full rounded-lg border border-border bg-background px-3 font-mono text-xs text-foreground outline-none focus:border-primary"
                        />
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="admin-vlm-prompt"
                        className="text-xs font-medium text-muted-foreground"
                      >
                        全局默认视觉解读提示词
                      </label>
                      <textarea
                        id="admin-vlm-prompt"
                        rows={3}
                        value={vlmPrompt}
                        onChange={(e) => setVlmPrompt(e.target.value)}
                        placeholder="留空则使用系统内置中文结构化图表解读提示词"
                        className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground outline-none focus:border-primary resize-y"
                      />
                    </div>

                    {/* Managed API Key Section */}
                    <div className="rounded-xl border border-border/80 bg-muted/25 p-3.5 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-medium text-foreground">
                            托管 VLM API Key 状态：
                          </span>
                          {settingsData?.vlm_api_key_configured ? (
                            <Badge variant="success">
                              <CheckCircle2 className="h-3 w-3" />
                              <span>
                                已加密托管
                                {settingsData.vlm_api_key_hint
                                  ? ` (${settingsData.vlm_api_key_hint})`
                                  : ""}
                              </span>
                            </Badge>
                          ) : (
                            <Badge variant="secondary">未配置托管密钥</Badge>
                          )}
                        </div>

                        {settingsData?.vlm_api_key_configured && (
                          <Button
                            type="button"
                            variant="destructive"
                            size="xs"
                            disabled={clearingVlmKey}
                            onClick={handleClearManagedVlmKey}
                          >
                            {clearingVlmKey ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Trash2 className="h-3 w-3" />
                            )}
                            <span>一键清除托管密钥</span>
                          </Button>
                        )}
                      </div>

                      <div className="flex items-center rounded-lg border border-border bg-background px-3 focus-within:border-primary">
                        <input
                          type={showVlmApiKey ? "text" : "password"}
                          autoComplete="new-password"
                          value={vlmApiKeyInput}
                          onChange={(e) => setVlmApiKeyInput(e.target.value)}
                          placeholder={
                            settingsData?.vlm_api_key_configured
                              ? "输入新的 API Key 以覆盖轮换；留空则保持当前托管密钥不变"
                              : "输入 OpenAI 兼容 API Key（将经服务端 Fernet 加密存储）"
                          }
                          className="h-8.5 w-full bg-transparent font-mono text-xs text-foreground outline-none placeholder:font-sans placeholder:text-muted-foreground"
                        />
                        <button
                          type="button"
                          onClick={() => setShowVlmApiKey((v) => !v)}
                          className="text-muted-foreground hover:text-foreground"
                          aria-label={showVlmApiKey ? "隐藏密钥" : "显示密钥"}
                        >
                          {showVlmApiKey ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="flex justify-end">
                    <Button type="submit" size="sm" disabled={savingSettings}>
                      {savingSettings ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Save className="h-3.5 w-3.5" />
                      )}
                      <span>保存系统与 VLM 配置</span>
                    </Button>
                  </div>
                </>
              )}
            </form>
          )}

          {/* ============================================================ */}
          {/* Tab 4: Audit Logs                                            */}
          {/* ============================================================ */}
          {activeTab === "audit" && (
            <div className="space-y-4">
              {/* Filter Bar */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative flex-1 min-w-[200px] max-w-xs">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <input
                      type="text"
                      value={auditActionFilter}
                      onChange={(e) => {
                        setAuditActionFilter(e.target.value);
                        setAuditOffset(0);
                      }}
                      placeholder="按动作关键字筛选（如 admin.user_update）..."
                      className="h-8 w-full rounded-lg border border-border bg-background pl-8 pr-3 text-xs text-foreground outline-none focus:border-primary"
                    />
                  </div>

                  <input
                    type="text"
                    value={auditUserIdFilter}
                    onChange={(e) => {
                      setAuditUserIdFilter(e.target.value);
                      setAuditOffset(0);
                    }}
                    placeholder="按用户 ID 筛选（可选）"
                    className="h-8 w-44 rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary placeholder:font-sans"
                  />

                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => loadAuditLogs()}
                    disabled={loadingAudit}
                  >
                    <RefreshCw
                      className={cn("h-3.5 w-3.5", loadingAudit && "animate-spin text-primary")}
                    />
                    <span>刷新</span>
                  </Button>
                </div>

                {/* Quick Action Filter Presets */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {AUDIT_ACTION_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => {
                        setAuditActionFilter(preset.value);
                        setAuditOffset(0);
                      }}
                      className={cn(
                        "rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                        auditActionFilter === preset.value
                          ? "border-primary bg-primary/12 text-primary"
                          : "border-border bg-card text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              {auditError && (
                <div className="flex items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>{auditError}</span>
                </div>
              )}

              {loadingAudit && auditLogs.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-14 text-xs text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  <span>正在加载审计日志...</span>
                </div>
              ) : auditLogs.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border py-12 text-center text-xs text-muted-foreground">
                  暂无匹配的审计日志记录
                </div>
              ) : (
                <div className="overflow-x-auto rounded-xl border border-border bg-card">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-border bg-muted/40 text-[11px] font-semibold text-muted-foreground">
                        <th className="px-3 py-2 whitespace-nowrap">时间</th>
                        <th className="px-3 py-2 whitespace-nowrap">操作人</th>
                        <th className="px-3 py-2 whitespace-nowrap">动作</th>
                        <th className="px-3 py-2 whitespace-nowrap">目标资源</th>
                        <th className="px-3 py-2 whitespace-nowrap">状态</th>
                        <th className="px-3 py-2 whitespace-nowrap">IP</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {auditLogs.map((log) => (
                        <tr key={log.id} className="hover:bg-muted/20 transition-colors">
                          <td className="px-3 py-2 font-mono text-[11px] text-muted-foreground whitespace-nowrap">
                            {formatDateTime(log.created_at)}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            <div className="font-medium text-foreground">
                              {log.username || "系统 / 匿名"}
                            </div>
                            {log.user_id && (
                              <div className="font-mono text-[10px] text-muted-foreground">
                                {log.user_id}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2">
                            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                              {log.action}
                            </code>
                            {log.detail && (
                              <div
                                className="mt-0.5 max-w-[260px] truncate text-[10.5px] text-muted-foreground"
                                title={log.detail}
                              >
                                {log.detail}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2 font-mono text-[11px] text-muted-foreground whitespace-nowrap">
                            {log.resource_type ? (
                              <span>
                                {log.resource_type}
                                {log.resource_id ? `:${log.resource_id}` : ""}
                              </span>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            <Badge variant={getStatusCodeVariant(log.status_code)}>
                              {log.status_code}
                            </Badge>
                          </td>
                          <td className="px-3 py-2 font-mono text-[11px] text-muted-foreground whitespace-nowrap">
                            {log.ip_address || "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Audit Pagination */}
              <div className="flex items-center justify-between border-t border-border pt-3 text-xs text-muted-foreground">
                <span>
                  第 {auditPage} / {auditTotalPages} 页 · 共 {auditTotal.toLocaleString()} 条日志
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={auditOffset <= 0 || loadingAudit}
                    onClick={() => {
                      const next = Math.max(0, auditOffset - AUDIT_PAGE_SIZE);
                      setAuditOffset(next);
                      loadAuditLogs(next);
                    }}
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                    <span>上一页</span>
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={auditOffset + AUDIT_PAGE_SIZE >= auditTotal || loadingAudit}
                    onClick={() => {
                      const next = auditOffset + AUDIT_PAGE_SIZE;
                      setAuditOffset(next);
                      loadAuditLogs(next);
                    }}
                  >
                    <span>下一页</span>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

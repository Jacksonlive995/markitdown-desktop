import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  Eye,
  EyeOff,
  Laptop,
  Loader2,
  Lock,
  Mail,
  Moon,
  RefreshCw,
  Server,
  ShieldCheck,
  Sun,
  User,
  UserPlus,
  WifiOff,
} from "lucide-react";
import { loginAccount, normalizeBaseUrl, registerAccount } from "../api";
import type {
  AuthTokenResponse,
  DeploymentMode,
  HealthResponse,
  ServerConfig,
} from "../types";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "@/lib/utils";

interface AuthScreenProps {
  config: ServerConfig;
  health: HealthResponse | null;
  serverError: string | null;
  checkingServer: boolean;
  dark: boolean;
  onToggleTheme: () => void;
  onAuthSuccess: (res: AuthTokenResponse) => void;
  onChangeServer: (next: { mode: DeploymentMode; baseUrl: string; token?: string }) => void;
  onRetryHealth: () => void;
}

const LOCAL_URL = "http://127.0.0.1:8000";
const USERNAME_RE = /^[a-zA-Z0-9_-]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validatePasswordStrength(password: string): string | null {
  if (password.length < 8 || password.length > 128) {
    return "密码长度需在 8 至 128 个字符之间";
  }
  if (!/[a-zA-Z]/.test(password) || !/\d/.test(password)) {
    return "密码必须同时包含至少 1 个英文字母和 1 个数字";
  }
  return null;
}

export function AuthScreen({
  config,
  health,
  serverError,
  checkingServer,
  dark,
  onToggleTheme,
  onAuthSuccess,
  onChangeServer,
  onRetryHealth,
}: AuthScreenProps) {
  const bootstrapAdminNeeded = Boolean(health?.bootstrap_admin_needed);
  const allowRegistration = health ? Boolean(health.allow_registration) : true;
  const canRegister = bootstrapAdminNeeded || allowRegistration;

  const [tab, setTab] = useState<"login" | "register">(
    bootstrapAdminNeeded ? "register" : "login",
  );

  // Login form state
  const [identifier, setIdentifier] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [showLoginPassword, setShowLoginPassword] = useState(false);

  // Register form state
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [regPassword, setRegPassword] = useState("");
  const [regConfirmPassword, setRegConfirmPassword] = useState("");
  const [showRegPassword, setShowRegPassword] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Server switcher panel state
  const [serverPanelOpen, setServerPanelOpen] = useState(false);
  const [customUrl, setCustomUrl] = useState(config.baseUrl);

  // Sync default tab when health response arrives or changes
  useEffect(() => {
    if (bootstrapAdminNeeded) {
      setTab("register");
    } else if (!canRegister) {
      setTab("login");
    }
  }, [bootstrapAdminNeeded, canRegister]);

  // Open server switcher automatically if server is unreachable
  useEffect(() => {
    if (!checkingServer && !health && serverError) {
      setServerPanelOpen(true);
    }
  }, [checkingServer, health, serverError]);

  useEffect(() => {
    setCustomUrl(config.baseUrl);
  }, [config.baseUrl]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!identifier.trim()) {
      setFormError("请输入用户名或邮箱");
      return;
    }
    if (!loginPassword) {
      setFormError("请输入登录密码");
      return;
    }

    setSubmitting(true);
    try {
      const res = await loginAccount(config, {
        identifier: identifier.trim(),
        password: loginPassword,
      });
      onAuthSuccess(res);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "登录失败，请检查账号和密码");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const trimmedUsername = username.trim();
    const trimmedEmail = email.trim();
    const trimmedDisplay = displayName.trim();

    if (!USERNAME_RE.test(trimmedUsername)) {
      setFormError("用户名需为 3~32 位字母、数字、下划线或短横线");
      return;
    }
    if (!EMAIL_RE.test(trimmedEmail) || trimmedEmail.length > 254) {
      setFormError("请输入有效的电子邮箱地址");
      return;
    }
    if (trimmedDisplay.length > 64) {
      setFormError("显示名称不能超过 64 个字符");
      return;
    }
    const pwdErr = validatePasswordStrength(regPassword);
    if (pwdErr) {
      setFormError(pwdErr);
      return;
    }
    if (regPassword !== regConfirmPassword) {
      setFormError("两次输入的密码不一致");
      return;
    }

    setSubmitting(true);
    try {
      const res = await registerAccount(config, {
        username: trimmedUsername,
        email: trimmedEmail,
        password: regPassword,
        display_name: trimmedDisplay || undefined,
      });
      onAuthSuccess(res);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "注册失败，请稍后重试");
    } finally {
      setSubmitting(false);
    }
  };

  const handleConnectCustomUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const normalized = normalizeBaseUrl(customUrl);
    if (!normalized) return;
    const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(normalized);
    onChangeServer({
      mode: isLocal ? "local" : "remote",
      baseUrl: normalized,
      token: "",
    });
  };

  const handleSwitchLocal = () => {
    setCustomUrl(LOCAL_URL);
    onChangeServer({
      mode: "local",
      baseUrl: LOCAL_URL,
      token: "",
    });
  };

  const normalizedCurrentUrl = normalizeBaseUrl(config.baseUrl);
  const isFormDisabled = submitting || checkingServer || !health;

  return (
    <div className="relative flex min-h-full flex-col bg-background text-foreground safe-top safe-bottom overflow-y-auto">
      {/* Subtle atmospheric top glow */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-x-0 top-0 h-72 bg-gradient-to-b from-primary/[0.08] via-primary/[0.02] to-transparent"
      />

      {/* Minimal Top Bar */}
      <header className="relative z-10 flex h-14 shrink-0 items-center justify-between px-4 sm:px-6">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-primary to-[#5856d6] text-xs font-bold text-white shadow-xs">
            M
          </div>
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold tracking-tight text-foreground">
              MarkItDown Studio
            </span>
            <Badge variant="default" className="text-[10px]">
              Enterprise
            </Badge>
          </div>
        </div>

        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onToggleTheme}
          title={dark ? "切换浅色外观" : "切换深色外观"}
        >
          {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </Button>
      </header>

      {/* Main Centered Auth Card */}
      <main className="relative z-10 flex flex-1 flex-col items-center justify-center px-4 py-6 sm:py-10">
        <div className="w-full max-w-[420px] space-y-4">
          {/* Heading */}
          <div className="text-center space-y-1.5">
            <h1 className="text-xl font-bold tracking-tight text-foreground sm:text-2xl">
              {bootstrapAdminNeeded
                ? "初始化企业工作台"
                : tab === "register"
                  ? "创建个人工作空间"
                  : "登录到工作台"}
            </h1>
            <p className="text-xs text-muted-foreground leading-relaxed">
              多用户隔离存储 · 双引擎高精度文档解析 · 端到端安全访问
            </p>
          </div>

          {/* Bootstrap Admin Banner */}
          {bootstrapAdminNeeded && (
            <div className="flex items-start gap-2.5 rounded-2xl border border-primary/30 bg-primary/[0.08] px-4 py-3 text-xs leading-relaxed">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
              <div className="space-y-0.5">
                <div className="font-semibold text-foreground">
                  首次部署引导：注册首个账号将自动成为系统管理员
                </div>
                <p className="text-[11.5px] text-muted-foreground">
                  当前服务端尚未初始化任何账号。完成注册后即可进入完整企业工作台。
                </p>
              </div>
            </div>
          )}

          {/* Server Unreachable Banner */}
          {!checkingServer && !health && serverError && (
            <div className="flex items-start justify-between gap-2.5 rounded-2xl border border-destructive/30 bg-destructive/[0.08] px-4 py-3 text-xs">
              <div className="flex items-start gap-2 min-w-0">
                <WifiOff className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                <div className="min-w-0 space-y-0.5">
                  <div className="font-semibold text-destructive">无法连接到服务端</div>
                  <p className="break-words text-[11.5px] text-muted-foreground">{serverError}</p>
                </div>
              </div>
              <Button
                variant="secondary"
                size="xs"
                onClick={onRetryHealth}
                className="shrink-0"
              >
                <RefreshCw className="h-3 w-3" />
                <span>重试</span>
              </Button>
            </div>
          )}

          {/* Auth Card */}
          <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-card">
            <div className="p-5 sm:p-6 space-y-5">
              {/* Mode Switcher Tabs (only shown when registration is available) */}
              {canRegister ? (
                <div className="grid grid-cols-2 rounded-xl bg-secondary p-1 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      setTab("login");
                      setFormError(null);
                    }}
                    className={cn(
                      "inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition-all",
                      tab === "login"
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Lock className="h-3.5 w-3.5" />
                    <span>账号登录</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setTab("register");
                      setFormError(null);
                    }}
                    className={cn(
                      "inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition-all",
                      tab === "register"
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    <span>{bootstrapAdminNeeded ? "注册管理员" : "注册账号"}</span>
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2 text-[11.5px] text-muted-foreground">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-primary" />
                  <span>当前服务器仅支持管理员开通账号，请使用已有凭证登录</span>
                </div>
              )}

              {/* Inline Form Error */}
              {formError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="leading-relaxed">{formError}</span>
                </div>
              )}

              {/* Login Form */}
              {tab === "login" && (
                <form onSubmit={handleLoginSubmit} className="space-y-3.5">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="auth-identifier"
                      className="text-xs font-semibold text-foreground"
                    >
                      用户名或邮箱
                    </label>
                    <div className="flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-2 focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/40 transition-all">
                      <User className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <input
                        id="auth-identifier"
                        type="text"
                        autoComplete="username"
                        autoFocus
                        value={identifier}
                        onChange={(e) => {
                          setIdentifier(e.target.value);
                          setFormError(null);
                        }}
                        placeholder="输入用户名或电子邮箱"
                        className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="auth-login-password"
                      className="text-xs font-semibold text-foreground"
                    >
                      登录密码
                    </label>
                    <div className="flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-2 focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/40 transition-all">
                      <Lock className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <input
                        id="auth-login-password"
                        type={showLoginPassword ? "text" : "password"}
                        autoComplete="current-password"
                        value={loginPassword}
                        onChange={(e) => {
                          setLoginPassword(e.target.value);
                          setFormError(null);
                        }}
                        placeholder="请输入密码"
                        className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                      />
                      <button
                        type="button"
                        onClick={() => setShowLoginPassword((v) => !v)}
                        className="text-muted-foreground hover:text-foreground transition-colors"
                        aria-label={showLoginPassword ? "隐藏密码" : "显示密码"}
                      >
                        {showLoginPassword ? (
                          <EyeOff className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <Button
                    type="submit"
                    size="lg"
                    disabled={isFormDisabled}
                    className="w-full mt-1"
                  >
                    {submitting ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>正在验证身份...</span>
                      </>
                    ) : (
                      <span>登录工作台</span>
                    )}
                  </Button>
                </form>
              )}

              {/* Register Form */}
              {tab === "register" && canRegister && (
                <form onSubmit={handleRegisterSubmit} className="space-y-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label
                        htmlFor="auth-reg-username"
                        className="text-xs font-semibold text-foreground"
                      >
                        用户名 <span className="text-destructive">*</span>
                      </label>
                      <div className="flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-2 focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/40 transition-all">
                        <User className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <input
                          id="auth-reg-username"
                          type="text"
                          autoComplete="username"
                          autoFocus
                          value={username}
                          onChange={(e) => {
                            setUsername(e.target.value);
                            setFormError(null);
                          }}
                          placeholder="alice_01"
                          className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                        />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label
                        htmlFor="auth-reg-display"
                        className="text-xs font-semibold text-foreground"
                      >
                        显示名称 <span className="text-[10.5px] font-normal text-muted-foreground">(可选)</span>
                      </label>
                      <div className="flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-2 focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/40 transition-all">
                        <input
                          id="auth-reg-display"
                          type="text"
                          autoComplete="name"
                          value={displayName}
                          onChange={(e) => {
                            setDisplayName(e.target.value);
                            setFormError(null);
                          }}
                          placeholder="留空默认用户名"
                          className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                        />
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="auth-reg-email"
                      className="text-xs font-semibold text-foreground"
                    >
                      电子邮箱 <span className="text-destructive">*</span>
                    </label>
                    <div className="flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-2 focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/40 transition-all">
                      <Mail className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <input
                        id="auth-reg-email"
                        type="email"
                        autoComplete="email"
                        value={email}
                        onChange={(e) => {
                          setEmail(e.target.value);
                          setFormError(null);
                        }}
                        placeholder="name@company.com"
                        className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="auth-reg-password"
                      className="text-xs font-semibold text-foreground"
                    >
                      设置密码 <span className="text-destructive">*</span>
                    </label>
                    <div className="flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-2 focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/40 transition-all">
                      <Lock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <input
                        id="auth-reg-password"
                        type={showRegPassword ? "text" : "password"}
                        autoComplete="new-password"
                        value={regPassword}
                        onChange={(e) => {
                          setRegPassword(e.target.value);
                          setFormError(null);
                        }}
                        placeholder="至少 8 位，需同时含字母与数字"
                        className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                      />
                      <button
                        type="button"
                        onClick={() => setShowRegPassword((v) => !v)}
                        className="text-muted-foreground hover:text-foreground transition-colors"
                        aria-label={showRegPassword ? "隐藏密码" : "显示密码"}
                      >
                        {showRegPassword ? (
                          <EyeOff className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="auth-reg-confirm"
                      className="text-xs font-semibold text-foreground"
                    >
                      确认密码 <span className="text-destructive">*</span>
                    </label>
                    <div className="flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-2 focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/40 transition-all">
                      <Lock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <input
                        id="auth-reg-confirm"
                        type={showRegPassword ? "text" : "password"}
                        autoComplete="new-password"
                        value={regConfirmPassword}
                        onChange={(e) => {
                          setRegConfirmPassword(e.target.value);
                          setFormError(null);
                        }}
                        placeholder="再次输入密码"
                        className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                      />
                    </div>
                  </div>

                  <Button
                    type="submit"
                    size="lg"
                    disabled={isFormDisabled}
                    className="w-full mt-1"
                  >
                    {submitting ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>正在创建账号...</span>
                      </>
                    ) : (
                      <span>
                        {bootstrapAdminNeeded ? "注册并初始化管理员" : "注册并进入工作台"}
                      </span>
                    )}
                  </Button>
                </form>
              )}
            </div>

            {/* Bottom Server Connection Switcher */}
            <div className="border-t border-border bg-muted/30 px-5 py-3">
              <button
                type="button"
                onClick={() => setServerPanelOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <span
                    className={cn(
                      "h-2 w-2 shrink-0 rounded-full",
                      checkingServer
                        ? "bg-warning animate-pulse"
                        : health
                          ? "bg-success"
                          : "bg-destructive",
                    )}
                  />
                  <span className="truncate font-mono text-[11px]">{normalizedCurrentUrl}</span>
                </span>
                <span className="inline-flex shrink-0 items-center gap-1 font-medium text-primary">
                  <span>切换服务器 / 本机模式</span>
                  {serverPanelOpen ? (
                    <ChevronUp className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" />
                  )}
                </span>
              </button>

              {serverPanelOpen && (
                <div className="mt-3 space-y-3 border-t border-border/70 pt-3">
                  {/* Server status chips */}
                  {health && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="success" className="text-[10px]">
                        <CheckCircle2 className="h-2.5 w-2.5" />
                        在线 v{health.version || "4.0"}
                      </Badge>
                      <Badge variant="secondary" className="text-[10px]">
                        {health.deployment_mode === "enterprise" ? "企业多用户模式" : "本机单机模式"}
                      </Badge>
                      {health.engines.docling && (
                        <Badge variant="outline" className="text-[10px]">
                          MarkItDown + Docling
                        </Badge>
                      )}
                    </div>
                  )}

                  {/* Quick Local Mode Switch */}
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={handleSwitchLocal}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors",
                        normalizedCurrentUrl === LOCAL_URL
                          ? "border-primary bg-primary/10 text-primary"
                          : "border-border bg-card text-foreground hover:bg-accent",
                      )}
                    >
                      <Laptop className="h-3 w-3" />
                      <span>本机模式 (127.0.0.1:8000)</span>
                    </button>

                    {(config.savedProfiles ?? [])
                      .filter((p) => normalizeBaseUrl(p.baseUrl) !== LOCAL_URL)
                      .map((prof) => {
                        const isActive =
                          normalizeBaseUrl(prof.baseUrl) === normalizedCurrentUrl;
                        return (
                          <button
                            key={prof.id}
                            type="button"
                            onClick={() => {
                              setCustomUrl(prof.baseUrl);
                              onChangeServer({
                                mode: prof.mode,
                                baseUrl: prof.baseUrl,
                                token: prof.token,
                              });
                            }}
                            className={cn(
                              "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors",
                              isActive
                                ? "border-primary bg-primary/10 text-primary"
                                : "border-border bg-card text-foreground hover:bg-accent",
                            )}
                          >
                            <Server className="h-3 w-3 opacity-70" />
                            <span>{prof.name}</span>
                          </button>
                        );
                      })}
                  </div>

                  {/* Custom Enterprise Server URL */}
                  <form onSubmit={handleConnectCustomUrl} className="flex items-center gap-2">
                    <div className="flex flex-1 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 focus-within:border-primary">
                      <Cloud className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <input
                        type="url"
                        value={customUrl}
                        onChange={(e) => setCustomUrl(e.target.value)}
                        placeholder="https://docs.your-company.com"
                        className="w-full bg-transparent font-mono text-[11.5px] text-foreground outline-none placeholder:text-muted-foreground"
                      />
                    </div>
                    <Button
                      type="submit"
                      variant="secondary"
                      size="sm"
                      disabled={!customUrl.trim() || checkingServer}
                      className="shrink-0"
                    >
                      {checkingServer ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <span>连接</span>
                      )}
                    </Button>
                  </form>
                </div>
              )}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}

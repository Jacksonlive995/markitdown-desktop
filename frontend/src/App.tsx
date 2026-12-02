import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast, Toaster } from "sonner";
import {
  Archive,
  Ban,
  BookMarked,
  Check,
  ChevronDown,
  Code2,
  Command as CommandIcon,
  Copy,
  Cpu,
  Download,
  Eye,
  FileCode2,
  FileText,
  FolderOpen,
  HardDrive,
  KeyRound,
  Layers,
  Loader2,
  LogOut,
  Moon,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Pin,
  Printer,
  RefreshCw,
  RotateCcw,
  Save,
  Settings,
  Share2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  SplitSquareHorizontal,
  Sun,
  Trash2,
  User,
  UserCog,
  XCircle,
  Zap,
} from "lucide-react";
import {
  analyzeTaskAsset,
  batchDeleteTasks,
  cancelTask,
  convertTextSnippet,
  convertUrl,
  deleteTask,
  downloadExportZip,
  downloadLocalHtml,
  downloadLocalMarkdown,
  downloadLocalTxt,
  exportTaskToVault,
  fetchCurrentUser,
  fetchHealth,
  fetchStreamTicket,
  getTask,
  listTasks,
  logoutAccount,
  normalizeBaseUrl,
  printDocumentAsPdf,
  refreshSessionSingleFlight,
  retryTask,
  stripCredentialsFromHtml,
  subscribeTaskEvents,
  updateTaskMarkdown,
  updateTaskMeta,
  uploadFile,
} from "./api";
import { AccountModal, getUserInitials, type AccountModalTab } from "./components/AccountModal";
import { AdminConsoleModal } from "./components/AdminConsoleModal";
import { AuthScreen } from "./components/AuthScreen";
import { CommandPalette } from "./components/CommandPalette";
import { ConvertHub } from "./components/ConvertHub";
import { InspectorPanel } from "./components/InspectorPanel";
import { getFileTypeVisual, LibrarySidebar } from "./components/LibrarySidebar";
import { MarkdownPreview } from "./components/MarkdownPreview";
import { PublicShareView } from "./components/PublicShareView";
import { SettingsModal } from "./components/SettingsModal";
import { ShareModal } from "./components/ShareModal";
import { SourceViewer } from "./components/SourceViewer";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "./components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip";
import { useAuthStore } from "./stores/auth-store";
import { useUiStore } from "./stores/ui-store";
import type {
  AuthTokenResponse,
  CleanupAction,
  ConversionTask,
  DeploymentMode,
  EngineChoice,
  HealthResponse,
  WorkspaceMode,
} from "./types";
import {
  analyzeMarkdown,
  applyMarkdownCleanup,
  extractToc,
  formatBytes,
  formatDuration,
  SAMPLE_SHOWCASE_MARKDOWN,
  stripMarkdownToPlainText,
} from "./utils/markdown";
import { cn, isMac } from "./lib/utils";

const MarkdownEditor = lazy(() => import("./components/MarkdownEditor"));

function EditorLoadingFallback() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2.5 bg-card text-muted-foreground">
      <Loader2 className="h-5 w-5 animate-spin text-primary" />
      <span className="text-xs">正在按需加载 CodeMirror 6 源码编辑器...</span>
    </div>
  );
}

async function tryAutoStartLocalBackend(): Promise<boolean> {
  try {
    const win = window as Window & { __TAURI_INTERNALS__?: unknown };
    if (!win.__TAURI_INTERNALS__) return false;
    const { invoke } = await import("@tauri-apps/api/core");
    const status = await invoke<string>("ensure_local_backend");
    return status === "started" || status === "already_running";
  } catch {
    return false;
  }
}

function parsePublicShareToken(): string | null {
  const pathMatch = /^\/s\/([A-Za-z0-9_-]+)$/.exec(window.location.pathname);
  if (pathMatch) return pathMatch[1];
  const hashMatch = /^#\/s\/([A-Za-z0-9_-]+)$/.exec(window.location.hash);
  if (hashMatch) return hashMatch[1];
  return null;
}

export default function App() {
  const [publicShareToken, setPublicShareToken] = useState<string | null>(() =>
    parsePublicShareToken(),
  );

  useEffect(() => {
    const syncShareRoute = () => setPublicShareToken(parsePublicShareToken());
    window.addEventListener("hashchange", syncShareRoute);
    window.addEventListener("popstate", syncShareRoute);
    return () => {
      window.removeEventListener("hashchange", syncShareRoute);
      window.removeEventListener("popstate", syncShareRoute);
    };
  }, []);

  if (publicShareToken) {
    return (
      <PublicShareView
        token={publicShareToken}
        onBackToApp={() => {
          if (/^\/s\//.test(window.location.pathname)) {
            window.history.pushState(null, "", "/");
          } else {
            window.location.hash = "";
          }
          setPublicShareToken(null);
        }}
      />
    );
  }

  return <WorkspaceApp />;
}

function WorkspaceApp() {
  const {
    config,
    setConfig,
    setTypography,
    engine,
    setEngine,
    conversionOptions,
    setConversionOptions,
    syncScroll,
    setSyncScroll,
    sidebarCollapsed,
    setSidebarCollapsed,
    inspectorOpen,
    setInspectorOpen,
    inspectorTab,
    setInspectorTab,
    mobileInspectorOpen,
    setMobileInspectorOpen,
    workspaceMode,
    setWorkspaceMode,
    editSubMode,
    setEditSubMode,
    mobileTab,
    setMobileTab,
    settingsOpen,
    setSettingsOpen,
    commandOpen,
    setCommandOpen,
    searchQuery,
    setSearchQuery,
    statusFilter,
    setStatusFilter,
    sortField,
    setSortField,
    batchMode,
    setBatchMode,
    selectedTaskIds,
    toggleBatchSelect,
    setSelectedTaskIds,
    activeHeadingId,
    setActiveHeadingId,
  } = useUiStore();

  const {
    accessToken,
    user,
    streamTicket,
    syncServerBaseUrl,
    setSession,
    clearSession,
    setUser,
    setStreamTicket,
  } = useAuthStore();

  const [systemDark, setSystemDark] = useState<boolean>(
    () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false,
  );
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthOnline, setHealthOnline] = useState<boolean>(false);
  const [authBootstrapping, setAuthBootstrapping] = useState<boolean>(true);
  const [serverError, setServerError] = useState<string | null>(null);
  const [accountModalOpen, setAccountModalOpen] = useState<boolean>(false);
  const [accountModalTab, setAccountModalTab] = useState<AccountModalTab>("profile");
  const [shareModalOpen, setShareModalOpen] = useState<boolean>(false);
  const [adminConsoleOpen, setAdminConsoleOpen] = useState<boolean>(false);

  const [tasks, setTasks] = useState<ConversionTask[]>([]);
  const [searchHits, setSearchHits] = useState<ConversionTask[] | null>(null);
  const [searching, setSearching] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedTask, setSelectedTask] = useState<ConversionTask | null>(null);
  const [draftMarkdown, setDraftMarkdown] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [exportingVault, setExportingVault] = useState(false);
  const [proofreadRightMode, setProofreadRightMode] = useState<"preview" | "edit">("preview");
  const [sourceWidthPct, setSourceWidthPct] = useState(46);

  const previewArticleRef = useRef<HTMLElement | null>(null);
  const previewScrollRef = useRef<HTMLDivElement | null>(null);
  const compareContainerRef = useRef<HTMLDivElement | null>(null);
  const resizingRef = useRef(false);
  const selectedIdRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  const autoStartAttemptedRef = useRef(false);
  const lastTicketErrorRefreshRef = useRef(0);
  const workspaceEpochRef = useRef(0);

  selectedIdRef.current = selectedId;
  dirtyRef.current = dirty;

  const resetWorkspaceState = useCallback(() => {
    workspaceEpochRef.current += 1;
    setTasks([]);
    setSearchHits(null);
    setSelectedId(null);
    setSelectedTask(null);
    setDraftMarkdown("");
    setDirty(false);
    setSelectedTaskIds([]);
    setBatchMode(false);
    setShareModalOpen(false);
    setAdminConsoleOpen(false);
  }, [setBatchMode, setSelectedTaskIds]);

  const isEnterpriseServer =
    health?.deployment_mode === "enterprise" || health?.auth_mode === "jwt";
  const isAuthenticated = !isEnterpriseServer || Boolean(accessToken && user);
  const vaultExportEnabled = health
    ? health.features
      ? health.features.includes("vault_export")
      : health.deployment_mode !== "enterprise"
    : config.mode === "local";
  const activeStreamTicket = isEnterpriseServer ? streamTicket : null;

  const canWebShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

  // Keep auth store aligned with the active server baseUrl and clear workspace on tenant/server switch
  useEffect(() => {
    syncServerBaseUrl(config.baseUrl);
    resetWorkspaceState();
  }, [config.baseUrl, user?.id, syncServerBaseUrl, resetWorkspaceState]);

  // Listen to OS dark mode changes
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const handler = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  const effectiveDark =
    config.theme === "system" ? systemDark : config.theme === "dark";

  useEffect(() => {
    document.documentElement.classList.toggle("dark", effectiveDark);
    document.documentElement.setAttribute(
      "data-theme",
      effectiveDark ? "dark" : "light",
    );
  }, [effectiveDark]);

  const refreshUserProfileQuietly = useCallback(async () => {
    if (!isEnterpriseServer) return;
    const state = useAuthStore.getState();
    if (!state.accessToken) return;
    const epoch = workspaceEpochRef.current;
    try {
      const me = await fetchCurrentUser(config);
      if (workspaceEpochRef.current === epoch) {
        setUser(me);
      }
    } catch {
      // ignore transient quota refresh error
    }
  }, [config, isEnterpriseServer, setUser]);

  // Refresh server health, auth session & tasks when committed config changes
  const refreshServer = useCallback(
    async (silent = false) => {
      const normalizedUrl = normalizeBaseUrl(config.baseUrl);
      syncServerBaseUrl(normalizedUrl);
      setServerError(null);
      try {
        const h = await fetchHealth(config);
        setHealth(h);
        setHealthOnline(true);

        const enterprise = h.deployment_mode === "enterprise" || h.auth_mode === "jwt";
        if (enterprise) {
          const authState = useAuthStore.getState();
          let sessionActive = false;

          if (authState.accessToken) {
            try {
              const me = await fetchCurrentUser(config);
              setUser(me);
              sessionActive = true;
            } catch {
              clearSession(normalizedUrl);
            }
          } else if (authState.refreshToken) {
            const refreshed = await refreshSessionSingleFlight(config);
            if (refreshed?.access_token) {
              sessionActive = true;
            }
          }

          if (!sessionActive) {
            setTasks([]);
            setSelectedId(null);
            setSelectedTask(null);
            return;
          }

          try {
            const issued = await fetchStreamTicket(config);
            setStreamTicket(issued.ticket, issued.expires_in, normalizedUrl);
          } catch {
            // ticket effect will retry
          }

          const list = await listTasks(config);
          setTasks(list);
        } else {
          const list = await listTasks(config);
          setTasks(list);
        }
      } catch (err) {
        // In Tauri local mode, attempt once to start local backend automatically
        if (config.mode === "local" && !autoStartAttemptedRef.current) {
          autoStartAttemptedRef.current = true;
          const started = await tryAutoStartLocalBackend();
          if (started) {
            window.setTimeout(() => {
              refreshServer(true);
            }, 1800);
            return;
          }
        }
        const message =
          err instanceof Error ? err.message : "无法连接到后端服务，请检查设置中的服务地址";
        setHealth(null);
        setHealthOnline(false);
        setServerError(message);
        if (!silent) {
          toast.error(message);
        }
      } finally {
        setAuthBootstrapping(false);
      }
    },
    [config, syncServerBaseUrl, setUser, clearSession, setStreamTicket],
  );

  useEffect(() => {
    refreshServer(true);
  }, [refreshServer]);

  // Clear workspace data if enterprise session is cleared/expired
  useEffect(() => {
    if (isEnterpriseServer && !accessToken) {
      setTasks([]);
      setSearchHits(null);
      setSelectedId(null);
      setSelectedTask(null);
      setDraftMarkdown("");
      setDirty(false);
      setAccountModalOpen(false);
      setShareModalOpen(false);
      setAdminConsoleOpen(false);
      setCommandOpen(false);
    }
  }, [isEnterpriseServer, accessToken, setCommandOpen]);

  // Periodic stream-ticket auto-renewal for Enterprise SSE / assets / source preview
  useEffect(() => {
    if (!healthOnline || !isEnterpriseServer || !accessToken || !user) return;

    let cancelled = false;
    let timerId: number | null = null;

    const renewTicket = async () => {
      try {
        const res = await fetchStreamTicket(config);
        if (cancelled) return;
        setStreamTicket(res.ticket, res.expires_in, config.baseUrl);
        const leadSeconds = Math.min(45, Math.max(5, Math.floor(res.expires_in * 0.25)));
        const renewDelayMs = Math.max(5_000, (res.expires_in - leadSeconds) * 1000);
        timerId = window.setTimeout(renewTicket, renewDelayMs);
      } catch {
        if (!cancelled) {
          timerId = window.setTimeout(renewTicket, 20_000);
        }
      }
    };

    const currentState = useAuthStore.getState();
    const remainingMs =
      currentState.streamTicket && currentState.streamTicketExpiresAt
        ? currentState.streamTicketExpiresAt - Date.now()
        : 0;

    if (remainingMs > 45_000) {
      timerId = window.setTimeout(renewTicket, remainingMs - 45_000);
    } else {
      renewTicket();
    }

    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [healthOnline, isEnterpriseServer, accessToken, user?.id, config, setStreamTicket]);

  // Desktop notification helper when background tasks finish
  const notifyTaskDone = useCallback(
    (task: ConversionTask) => {
      if (!config.desktopNotifications) return;
      if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
      if (!document.hidden && selectedIdRef.current === task.task_id) return;
      try {
        new Notification("MarkItDown 转换完成", {
          body: `「${task.filename}」已通过 ${task.engine_used || task.engine_requested} 解析完成`,
        });
      } catch {
        // ignore notification errors
      }
    },
    [config.desktopNotifications],
  );

  // Real-time SSE live updates for task progress & status changes
  useEffect(() => {
    if (!healthOnline || !isAuthenticated) return;
    if (isEnterpriseServer && !streamTicket) return;
    const epoch = workspaceEpochRef.current;

    const unsubscribe = subscribeTaskEvents(
      config,
      (evt) => {
        if (workspaceEpochRef.current !== epoch) return;
        if (!evt.task) return;
        const incoming = evt.task;

        if (evt.type === "task_deleted") {
          setTasks((prev) => prev.filter((t) => t.task_id !== incoming.task_id));
          if (selectedIdRef.current === incoming.task_id) {
            setSelectedId(null);
          }
          refreshUserProfileQuietly();
          return;
        }

        setTasks((prev) => {
          const exists = prev.some((t) => t.task_id === incoming.task_id);
          if (exists) {
            return prev.map((t) => (t.task_id === incoming.task_id ? { ...t, ...incoming } : t));
          }
          return [incoming, ...prev];
        });

        if (selectedIdRef.current === incoming.task_id) {
          if (evt.type === "task_completed") {
            getTask(config, incoming.task_id)
              .then((detail) => {
                if (workspaceEpochRef.current !== epoch) return;
                setSelectedTask(detail);
                if (!dirtyRef.current) {
                  setDraftMarkdown(detail.markdown ?? "");
                }
              })
              .catch(() => {});
          } else {
            setSelectedTask((prev) => (prev ? { ...prev, ...incoming } : incoming));
          }
        }

        if (evt.type === "task_completed") {
          notifyTaskDone(incoming);
          refreshUserProfileQuietly();
        }
      },
      () => {
        if (!isEnterpriseServer) return;
        const now = Date.now();
        if (now - lastTicketErrorRefreshRef.current < 15_000) return;
        lastTicketErrorRefreshRef.current = now;
        fetchStreamTicket(config)
          .then((res) => setStreamTicket(res.ticket, res.expires_in, config.baseUrl))
          .catch(() => {});
      },
      activeStreamTicket,
    );

    return unsubscribe;
  }, [
    config,
    healthOnline,
    isAuthenticated,
    isEnterpriseServer,
    streamTicket,
    activeStreamTicket,
    notifyTaskDone,
    refreshUserProfileQuietly,
    setStreamTicket,
  ]);

  // Fallback polling for active tasks (if SSE ever drops)
  useEffect(() => {
    if (!healthOnline || !isAuthenticated) return;
    const hasPending = tasks.some(
      (t) => t.status === "queued" || t.status === "processing",
    );
    if (!hasPending) return;

    const epoch = workspaceEpochRef.current;
    const timer = window.setInterval(async () => {
      try {
        const list = await listTasks(config);
        if (workspaceEpochRef.current !== epoch) return;
        setTasks(list);
        if (selectedId) {
          const detail = await getTask(config, selectedId);
          if (workspaceEpochRef.current !== epoch) return;
          setSelectedTask(detail);
          if (detail.status === "completed" && !dirty) {
            setDraftMarkdown(detail.markdown ?? "");
          }
        }
      } catch {
        // ignore transient polling error
      }
    }, 3000);

    return () => window.clearInterval(timer);
  }, [tasks, config, selectedId, dirty, healthOnline, isAuthenticated]);

  // Full-text backend search (filename + Markdown body content)
  useEffect(() => {
    if (!isAuthenticated) return;
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      listTasks(config, q)
        .then((res) => {
          if (!cancelled) setSearchHits(res);
        })
        .catch(() => {
          if (!cancelled) setSearchHits(null);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [config, searchQuery, isAuthenticated]);

  // Load selected task details
  useEffect(() => {
    if (!selectedId || !isAuthenticated) {
      setSelectedTask(null);
      setDraftMarkdown("");
      setDirty(false);
      return;
    }
    let cancelled = false;
    const epoch = workspaceEpochRef.current;
    getTask(config, selectedId)
      .then((detail) => {
        if (cancelled || workspaceEpochRef.current !== epoch) return;
        setSelectedTask(detail);
        setDraftMarkdown(detail.markdown ?? "");
        setDirty(false);
      })
      .catch((err) => {
        if (!cancelled && workspaceEpochRef.current === epoch) {
          setSelectedTask(null);
          setDraftMarkdown("");
          setDirty(false);
          toast.error(err instanceof Error ? err.message : "加载任务详情失败");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [config, selectedId, isAuthenticated]);

  // Save markdown handler
  const handleSaveMarkdown = useCallback(
    async (silent = false) => {
      if (!selectedTask || selectedTask.status !== "completed" || !dirty) return;
      setSaving(true);
      try {
        const updated = await updateTaskMarkdown(
          config,
          selectedTask.task_id,
          draftMarkdown,
        );
        setSelectedTask(updated);
        setTasks((prev) =>
          prev.map((t) =>
            t.task_id === updated.task_id
              ? {
                  ...t,
                  markdown_length: updated.markdown_length,
                  edited: updated.edited,
                }
              : t,
          ),
        );
        setDirty(false);
        if (!silent) toast.success("文档修改已保存");
      } catch (err) {
        if (!silent) {
          toast.error(err instanceof Error ? err.message : "保存失败");
        }
      } finally {
        setSaving(false);
      }
    },
    [selectedTask, dirty, config, draftMarkdown],
  );

  // Auto-save debounce (1.5s)
  useEffect(() => {
    if (!config.autoSave || !dirty || !selectedTask || selectedTask.status !== "completed") {
      return;
    }
    const timer = window.setTimeout(() => {
      handleSaveMarkdown(true);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [config.autoSave, dirty, draftMarkdown, selectedTask, handleSaveMarkdown]);

  // Global keyboard shortcuts
  useEffect(() => {
    if (!isAuthenticated) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandOpen((v) => !v);
      } else if (mod && e.key.toLowerCase() === "s") {
        e.preventDefault();
        handleSaveMarkdown(false);
      } else if (mod && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      } else if (mod && e.key === "1" && selectedTask) {
        e.preventDefault();
        setWorkspaceMode("read");
      } else if (mod && e.key === "2" && selectedTask) {
        e.preventDefault();
        setWorkspaceMode("edit");
      } else if (mod && e.key === "3" && selectedTask) {
        e.preventDefault();
        setWorkspaceMode("proofread");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    isAuthenticated,
    handleSaveMarkdown,
    selectedTask,
    setCommandOpen,
    setSidebarCollapsed,
    setWorkspaceMode,
  ]);

  // Split resizer mouse events for Proofread mode
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!resizingRef.current || !compareContainerRef.current) return;
      const rect = compareContainerRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((e.clientX - rect.left) / rect.width) * 100;
      setSourceWidthPct(Math.min(72, Math.max(25, pct)));
    };
    const onUp = () => {
      resizingRef.current = false;
      document.body.style.cursor = "";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  const toc = useMemo(() => extractToc(draftMarkdown), [draftMarkdown]);
  const stats = useMemo(() => analyzeMarkdown(draftMarkdown), [draftMarkdown]);

  // Scroll spy for TOC active heading
  useEffect(() => {
    const container = previewScrollRef.current;
    if (!container || toc.length === 0) return;

    const onScroll = () => {
      const scrollTop = container.scrollTop;
      let currentId = toc[0]?.id ?? null;
      for (const item of toc) {
        const el = document.getElementById(item.id);
        if (el && el.offsetTop - 80 <= scrollTop) {
          currentId = item.id;
        }
      }
      setActiveHeadingId(currentId);
    };

    container.addEventListener("scroll", onScroll, { passive: true });
    return () => container.removeEventListener("scroll", onScroll);
  }, [toc, setActiveHeadingId, workspaceMode]);

  const scrollToHeading = (headingId: string) => {
    const el = document.getElementById(headingId);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      setActiveHeadingId(headingId);
      setMobileInspectorOpen(false);
    }
  };

  // File upload handler (supports single, multi, and recursive folder uploads)
  const handleUploadFiles = async (files: FileList | File[]) => {
    const arr = Array.from(files);
    if (arr.length === 0) return;
    setUploading(true);
    try {
      let lastId: string | null = null;
      for (const file of arr) {
        const created = await uploadFile(config, file, engine, conversionOptions);
        lastId = created.task_id;
      }
      const list = await listTasks(config);
      setTasks(list);
      refreshUserProfileQuietly();
      toast.success(
        arr.length === 1
          ? `已提交「${arr[0].name}」进行解析`
          : `已批量提交 ${arr.length} 个文档进入解析队列`,
      );
      if (lastId) {
        setSelectedId(lastId);
        setWorkspaceMode("read");
        setMobileTab("workspace");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "上传失败");
    } finally {
      setUploading(false);
    }
  };

  // URL fetch conversion handler
  const handleConvertUrl = async (url: string) => {
    try {
      const created = await convertUrl(config, url, engine, conversionOptions);
      const list = await listTasks(config);
      setTasks(list);
      refreshUserProfileQuietly();
      setSelectedId(created.task_id);
      setWorkspaceMode("read");
      setMobileTab("workspace");
      toast.success(`已抓取「${created.filename}」并进入解析队列`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "URL 抓取转换失败");
    }
  };

  // Snippet conversion handler
  const handleConvertSnippet = async (payload: {
    title: string;
    content: string;
    format: "html" | "txt" | "csv" | "json";
  }) => {
    try {
      const created = await convertTextSnippet(config, {
        ...payload,
        engine: "markitdown",
        frontmatter: conversionOptions.frontmatter,
      });
      const list = await listTasks(config);
      setTasks(list);
      refreshUserProfileQuietly();
      setSelectedId(created.task_id);
      setWorkspaceMode("read");
      setMobileTab("workspace");
      toast.success(`已创建「${created.filename}」转换任务`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "片段转换失败");
    }
  };

  // Load showcase academic sample
  const handleLoadSample = async () => {
    try {
      const created = await convertTextSnippet(config, {
        title: "深度学习文档版面解析研究报告",
        content: SAMPLE_SHOWCASE_MARKDOWN,
        format: "md",
        engine: "markitdown",
      });
      const list = await listTasks(config);
      setTasks(list);
      setSelectedId(created.task_id);
      setWorkspaceMode("read");
      setMobileTab("workspace");
      toast.success("已载入示例学术报告，可自由体验阅读排版、编辑、Diff 与清洗工具");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "载入示例失败，请确认后端服务已启动");
    }
  };

  // Single-asset AI Vision (VLM) analysis handler
  const handleAnalyzeAsset = async (assetFilename: string) => {
    if (!selectedTask) return;
    const hasLocalVlm = Boolean(
      config.vlmEnabled && config.vlmBaseUrl.trim() && config.vlmModel.trim(),
    );
    const hasServerVlm = Boolean(health?.vlm_configured);
    if (!hasLocalVlm && !hasServerVlm) {
      toast.info("请先在设置 → AI 视觉 (VLM) 中配置 OpenAI 兼容模型地址与模型名称");
      setSettingsOpen(true);
      return;
    }
    try {
      const res = await analyzeTaskAsset(config, selectedTask.task_id, assetFilename);
      const quoted = res.description
        .split(/\r?\n/)
        .map((line) => (line.trim() ? `> ${line}` : ">"))
        .join("\n");
      const block = `\n\n> **AI 视觉解读 (${res.model})**\n>\n${quoted}\n`;
      const targetPattern = new RegExp(
        `(!\\[[^\\]]*\\]\\(assets/${assetFilename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\))`,
      );
      setDraftMarkdown((prev) =>
        targetPattern.test(prev) ? prev.replace(targetPattern, `$1${block}`) : `${prev}${block}`,
      );
      setDirty(true);
      toast.success(`已完成「${assetFilename}」的 AI 视觉解读并插入正文`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "AI 视觉解读失败");
    }
  };

  // One-click export to local Obsidian / Knowledge Base vault
  const handleExportToVault = async () => {
    if (!vaultExportEnabled) {
      toast.info("多用户企业模式已禁用服务器本地路径写入，请使用导出 ZIP 或 Markdown");
      return;
    }
    if (!selectedTask || selectedTask.status !== "completed") return;
    if (!config.vaultPath.trim()) {
      toast.info("请先在设置 → Obsidian 知识库中配置本地知识库目录路径");
      setSettingsOpen(true);
      return;
    }
    setExportingVault(true);
    try {
      const res = await exportTaskToVault(config, selectedTask.task_id, draftMarkdown);
      toast.success(
        res.assets_copied > 0
          ? `已存入知识库：${res.md_path}（含 ${res.assets_copied} 张插图）`
          : `已存入知识库：${res.md_path}`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "存入知识库失败");
    } finally {
      setExportingVault(false);
    }
  };

  const handleSelectTask = (taskId: string) => {
    if (dirty && !config.autoSave) {
      handleSaveMarkdown(true);
    }
    setSelectedId(taskId);
    setMobileTab("workspace");
  };

  const handleOpenConvertHub = () => {
    setSelectedId(null);
    setMobileTab("hub");
  };

  const handleTogglePin = async (task: ConversionTask) => {
    try {
      const updated = await updateTaskMeta(config, task.task_id, {
        pinned: !task.pinned,
      });
      setTasks((prev) =>
        prev.map((t) => (t.task_id === task.task_id ? { ...t, pinned: updated.pinned } : t)),
      );
      if (selectedTask?.task_id === task.task_id) {
        setSelectedTask((prev) => (prev ? { ...prev, pinned: updated.pinned } : prev));
      }
      toast.success(updated.pinned ? "已星标置顶该文档" : "已取消星标置顶");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败");
    }
  };

  const handleRenameTask = async (taskId: string, newName: string) => {
    try {
      const updated = await updateTaskMeta(config, taskId, { filename: newName });
      setTasks((prev) =>
        prev.map((t) => (t.task_id === taskId ? { ...t, filename: updated.filename } : t)),
      );
      if (selectedTask?.task_id === taskId) {
        setSelectedTask((prev) => (prev ? { ...prev, filename: updated.filename } : prev));
      }
      toast.success("已重命名文档");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重命名失败");
    }
  };

  const handleRetryTask = async (taskId: string, overrideEngine?: EngineChoice) => {
    try {
      const updated = await retryTask(config, taskId, overrideEngine, conversionOptions);
      setTasks((prev) => prev.map((t) => (t.task_id === taskId ? updated : t)));
      if (selectedId === taskId) {
        setSelectedTask(updated);
        setDirty(false);
      }
      toast.success(
        `已使用 ${overrideEngine || updated.engine_requested} 引擎重新加入解析队列`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重新解析失败");
    }
  };

  const handleCancelTask = async (taskId: string) => {
    try {
      const updated = await cancelTask(config, taskId);
      setTasks((prev) => prev.map((t) => (t.task_id === taskId ? updated : t)));
      if (selectedId === taskId) {
        setSelectedTask(updated);
      }
      toast.info("已取消该解析任务");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消任务失败");
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    try {
      await deleteTask(config, taskId);
      setTasks((prev) => prev.filter((t) => t.task_id !== taskId));
      refreshUserProfileQuietly();
      if (selectedId === taskId) {
        setSelectedId(null);
      }
      toast.success("已删除该文档");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除失败");
    }
  };

  const handleBatchDelete = async (ids: string[]) => {
    if (ids.length === 0) return;
    try {
      const deleted = await batchDeleteTasks(config, ids);
      setTasks((prev) => prev.filter((t) => !deleted.includes(t.task_id)));
      refreshUserProfileQuietly();
      if (selectedId && deleted.includes(selectedId)) {
        setSelectedId(null);
      }
      setSelectedTaskIds([]);
      setBatchMode(false);
      toast.success(`已批量删除 ${deleted.length} 个文档`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "批量删除失败");
    }
  };

  const handleBatchExportZip = async (ids?: string[]) => {
    try {
      await downloadExportZip(config, ids && ids.length > 0 ? ids : undefined);
      toast.success("已打包下载 ZIP 归档（含 Markdown 与 assets 插图）");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "批量导出失败");
    }
  };

  const handleCleanup = (action: CleanupAction) => {
    const { result, summary } = applyMarkdownCleanup(draftMarkdown, action);
    if (result !== draftMarkdown) {
      setDraftMarkdown(result);
      setDirty(true);
      toast.success(summary);
    } else {
      toast.info("当前文档格式已经非常整洁，无需调整");
    }
  };

  const handleRestoreOriginal = () => {
    if (!selectedTask) return;
    const orig = selectedTask.original_markdown ?? selectedTask.markdown ?? "";
    setDraftMarkdown(orig);
    setDirty(true);
    toast.success("已还原为初始转换结果");
  };

  // Copy & Export Helpers
  const handleCopyMarkdown = async () => {
    if (!draftMarkdown) return;
    await navigator.clipboard.writeText(draftMarkdown);
    toast.success("已复制 Markdown 源码到剪贴板");
  };

  const handleCopyPlainText = async () => {
    if (!draftMarkdown) return;
    const plain = stripMarkdownToPlainText(draftMarkdown);
    await navigator.clipboard.writeText(plain);
    toast.success("已复制纯文本到剪贴板");
  };

  const handleCopyRichHtml = async () => {
    const htmlEl = previewArticleRef.current;
    if (!htmlEl) {
      await handleCopyMarkdown();
      return;
    }
    try {
      const html = stripCredentialsFromHtml(htmlEl.innerHTML);
      const plain = stripMarkdownToPlainText(draftMarkdown);
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard.write) {
        const item = new ClipboardItem({
          "text/html": new Blob([html], { type: "text/html" }),
          "text/plain": new Blob([plain], { type: "text/plain" }),
        });
        await navigator.clipboard.write([item]);
        toast.success("已复制富文本格式（可直接粘贴至飞书 / Notion / Word）");
        return;
      }
      await navigator.clipboard.writeText(html);
      toast.success("已复制 HTML 内容");
    } catch {
      await handleCopyMarkdown();
    }
  };

  const handleExportMd = () => {
    if (!selectedTask) return;
    downloadLocalMarkdown(draftMarkdown, selectedTask.filename, selectedTask.task_id);
    toast.success("已导出 .md 文件");
  };

  const handleExportHtml = async () => {
    if (!selectedTask) return;
    const htmlBody =
      previewArticleRef.current?.innerHTML ||
      `<pre>${draftMarkdown.replace(/</g, "&lt;")}</pre>`;
    await downloadLocalHtml(htmlBody, selectedTask.filename, selectedTask.task_id);
    toast.success("已导出独立排版 .html 网页（图片已自动转为 Base64 内嵌）");
  };

  const handleExportTxt = () => {
    if (!selectedTask) return;
    const plain = stripMarkdownToPlainText(draftMarkdown);
    downloadLocalTxt(plain, selectedTask.filename, selectedTask.task_id);
    toast.success("已导出 .txt 纯文本");
  };

  const handlePrintPdf = () => {
    if (!selectedTask) return;
    const htmlBody =
      previewArticleRef.current?.innerHTML ||
      `<pre>${draftMarkdown.replace(/</g, "&lt;")}</pre>`;
    printDocumentAsPdf(htmlBody, selectedTask.filename);
  };

  const handleNativeShare = async () => {
    if (!selectedTask || !canWebShare) return;
    try {
      const stem = selectedTask.filename.replace(/\.[^.]+$/, "") || selectedTask.task_id;
      const file = new File([draftMarkdown], `${stem}.md`, { type: "text/markdown" });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ title: stem, files: [file] });
      } else {
        await navigator.share({ title: stem, text: draftMarkdown });
      }
    } catch {
      // user cancelled share sheet
    }
  };

  const handleDownloadTaskFromSidebar = async (task: ConversionTask) => {
    try {
      const detail =
        selectedTask?.task_id === task.task_id
          ? { ...selectedTask, markdown: draftMarkdown }
          : await getTask(config, task.task_id);
      downloadLocalMarkdown(detail.markdown ?? "", detail.filename, detail.task_id);
      toast.success(`已导出 ${detail.filename}.md`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "导出失败");
    }
  };

  const toggleQuickTheme = () => {
    const next = effectiveDark ? "light" : "dark";
    setConfig((prev) => ({ ...prev, theme: next }));
  };

  const switchWorkspaceMode = (mode: WorkspaceMode) => {
    setWorkspaceMode(mode);
    if (mode === "proofread") {
      setSidebarCollapsed(true);
    }
  };

  const handleAuthSuccess = async (res: AuthTokenResponse) => {
    const normalizedUrl = normalizeBaseUrl(config.baseUrl);
    const wasBootstrap = Boolean(health?.bootstrap_admin_needed);
    setSession({
      baseUrl: normalizedUrl,
      accessToken: res.access_token,
      refreshToken: res.refresh_token,
      user: res.user,
    });
    setHealth((prev) =>
      prev ? { ...prev, bootstrap_admin_needed: false } : prev,
    );
    toast.success(
      wasBootstrap
        ? `系统管理员「${res.user.display_name}」初始化成功`
        : `欢迎回来，${res.user.display_name}`,
    );
    try {
      const [h, issued, list] = await Promise.all([
        fetchHealth(config).catch(() => null),
        fetchStreamTicket(config).catch(() => null),
        listTasks(config).catch(() => [] as ConversionTask[]),
      ]);
      if (h) setHealth(h);
      if (issued) setStreamTicket(issued.ticket, issued.expires_in, normalizedUrl);
      setTasks(list);
    } catch {
      // reactive effects will handle recovery
    }
  };

  const handleLogout = async () => {
    const currentRefresh = useAuthStore.getState().refreshToken;
    try {
      await logoutAccount(config, currentRefresh);
    } catch {
      // always clear local session even if network call fails
    }
    clearSession(config.baseUrl);
    resetWorkspaceState();
    setAccountModalOpen(false);
    setShareModalOpen(false);
    setAdminConsoleOpen(false);
    toast.success("已安全退出登录");
  };

  const handleSwitchServerFromAuth = (next: {
    mode: DeploymentMode;
    baseUrl: string;
    token?: string;
  }) => {
    const normalized = normalizeBaseUrl(next.baseUrl);
    syncServerBaseUrl(normalized);
    setAuthBootstrapping(true);
    setConfig((prev) => ({
      ...prev,
      mode: next.mode,
      baseUrl: normalized,
      token: next.token ?? "",
    }));
  };

  const completedCount = useMemo(
    () => tasks.filter((t) => t.status === "completed").length,
    [tasks],
  );

  const storageQuotaBytes = user ? Math.max(1, user.storage_quota_mb) * 1024 * 1024 : 1;
  const userStoragePct = user
    ? Math.min(100, Math.round((user.storage_used_bytes / storageQuotaBytes) * 100))
    : 0;

  if (authBootstrapping && !health) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-background text-foreground">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-primary to-[#5856d6] text-base font-bold text-white shadow-sm">
          M
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
          <span>正在连接 MarkItDown 服务端...</span>
        </div>
      </div>
    );
  }

  const shouldShowAuthScreen =
    (isEnterpriseServer && !isAuthenticated) ||
    (!healthOnline && config.mode === "remote" && !isAuthenticated);

  if (shouldShowAuthScreen) {
    return (
      <>
        <Toaster
          position="bottom-right"
          theme={effectiveDark ? "dark" : "light"}
          richColors
          closeButton
        />
        <AuthScreen
          config={config}
          health={health}
          serverError={serverError}
          checkingServer={authBootstrapping}
          dark={effectiveDark}
          onToggleTheme={toggleQuickTheme}
          onAuthSuccess={handleAuthSuccess}
          onChangeServer={handleSwitchServerFromAuth}
          onRetryHealth={() => {
            setAuthBootstrapping(true);
            refreshServer(false);
          }}
        />
      </>
    );
  }

  return (
    <TooltipProvider delayDuration={220}>
      <div className="flex h-full flex-col bg-background text-foreground safe-top">
        <Toaster
          position="bottom-right"
          theme={effectiveDark ? "dark" : "light"}
          richColors
          closeButton
        />

        {/* ============================================================ */}
        {/* Unified Cupertino Titlebar / Toolbar                         */}
        {/* ============================================================ */}
        <header className="z-20 flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-toolbar glass px-3 sm:px-4">
          {/* Left: Sidebar toggle + Brand + Active Document Title */}
          <div className="flex items-center gap-2 min-w-0">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="hidden md:inline-flex"
                  onClick={() => setSidebarCollapsed((v) => !v)}
                >
                  <PanelLeft className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {sidebarCollapsed ? "展开文档库侧栏" : "收起文档库侧栏"} ({isMac ? "⌘B" : "Ctrl+B"})
              </TooltipContent>
            </Tooltip>

            <button
              type="button"
              onClick={handleOpenConvertHub}
              className="flex items-center gap-2 rounded-lg px-1.5 py-1 transition-colors hover:bg-accent"
            >
              <div className="flex h-6 w-6 items-center justify-center rounded-md bg-gradient-to-br from-primary to-[#5856d6] text-xs font-bold text-white shadow-2xs">
                M
              </div>
              <span className="hidden text-[13px] font-semibold tracking-tight sm:inline">
                MarkItDown
              </span>
            </button>

            {selectedTask && (
              <>
                <span className="text-muted-foreground/40">/</span>
                <div className="flex items-center gap-1.5 min-w-0">
                  <span
                    className="truncate max-w-[140px] sm:max-w-[240px] text-[13px] font-semibold text-foreground"
                    title={selectedTask.filename}
                  >
                    {selectedTask.filename}
                  </span>
                  {dirty ? (
                    <Badge variant="warning" className="hidden sm:inline-flex">
                      未保存
                    </Badge>
                  ) : selectedTask.edited ? (
                    <Badge variant="secondary" className="hidden sm:inline-flex">
                      已微调
                    </Badge>
                  ) : null}
                </div>
              </>
            )}
          </div>

          {/* Center: 3-Mode Workspace Segmented Switcher (Read / Edit / Proofread) */}
          {selectedTask && selectedTask.status === "completed" && (
            <div className="inline-flex items-center rounded-xl bg-secondary p-0.5 text-xs shadow-2xs">
              {(
                [
                  ["read", "阅读", Eye],
                  ["edit", "编辑", Code2],
                  ["proofread", "校对", SplitSquareHorizontal],
                ] as const
              ).map(([modeKey, label, Icon]) => (
                <button
                  key={modeKey}
                  type="button"
                  onClick={() => switchWorkspaceMode(modeKey)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-[9px] px-2.5 sm:px-3 py-1 font-medium transition-all",
                    workspaceMode === modeKey
                      ? "bg-card text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          )}

          {/* Right: Command Palette + Save + Obsidian Vault + Export Menu + Inspector Toggle */}
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setCommandOpen(true)}
              className="hidden xl:inline-flex gap-2 text-muted-foreground h-7.5 px-2.5"
            >
              <CommandIcon className="h-3.5 w-3.5" />
              <span className="text-xs">命令面板</span>
              <kbd className="rounded bg-muted px-1.5 py-0.2 font-mono text-[10px]">
                {isMac ? "⌘K" : "Ctrl+K"}
              </kbd>
            </Button>

            {selectedTask && selectedTask.status === "completed" && (
              <>
                {dirty && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => handleSaveMarkdown(false)}
                    disabled={saving}
                    className="h-7.5"
                  >
                    {saving ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Save className="h-3.5 w-3.5 text-primary" />
                    )}
                    <span className="hidden sm:inline">保存</span>
                  </Button>
                )}

                {vaultExportEnabled && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={handleExportToVault}
                        disabled={exportingVault}
                        className="hidden md:inline-flex h-7.5 gap-1.5"
                      >
                        {exportingVault ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                        ) : (
                          <BookMarked className="h-3.5 w-3.5 text-primary" />
                        )}
                        <span>存入知识库</span>
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {config.vaultPath
                        ? `一键写入 ${config.vaultPath}/${config.vaultSubfolder || "MarkItDown"}`
                        : "点击绑定 Obsidian / 本地知识库文件夹"}
                    </TooltipContent>
                  </Tooltip>
                )}

                {isEnterpriseServer && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setShareModalOpen(true)}
                        className="h-7.5 gap-1.5"
                      >
                        <Share2 className="h-3.5 w-3.5 text-primary" />
                        <span className="hidden sm:inline">分享</span>
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>生成或管理文档只读外部分享链接</TooltipContent>
                  </Tooltip>
                )}

                {/* Consolidated Export Dropdown */}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="sm" className="h-7.5 gap-1">
                      <Download className="h-3.5 w-3.5" />
                      <span>导出</span>
                      <ChevronDown className="h-3 w-3 opacity-80" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-60">
                    <DropdownMenuLabel>
                      {vaultExportEnabled ? "知识库与本地导出" : "云端导出（推荐使用 .zip / .md）"}
                    </DropdownMenuLabel>
                    {vaultExportEnabled && (
                      <DropdownMenuItem onClick={handleExportToVault}>
                        <BookMarked className="h-3.5 w-3.5 text-primary" />
                        <span>一键存入知识库 (Obsidian)</span>
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem onClick={handleExportMd}>
                      <Download className="h-3.5 w-3.5" />
                      <span>导出 Markdown (.md)</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => handleBatchExportZip([selectedTask.task_id])}
                    >
                      <Archive className="h-3.5 w-3.5" />
                      <span>打包当前文档与插图 (.zip)</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={handleExportHtml}>
                      <FileCode2 className="h-3.5 w-3.5" />
                      <span>导出独立网页 (.html 内嵌图片)</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={handleExportTxt}>
                      <FileText className="h-3.5 w-3.5" />
                      <span>导出纯文本 (.txt)</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={handlePrintPdf}>
                      <Printer className="h-3.5 w-3.5" />
                      <span>打印 / 导出 PDF (.pdf)</span>
                    </DropdownMenuItem>
                    {canWebShare && (
                      <DropdownMenuItem onClick={handleNativeShare}>
                        <Share2 className="h-3.5 w-3.5" />
                        <span>系统分享 (Share Sheet)</span>
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel>复制到剪贴板</DropdownMenuLabel>
                    <DropdownMenuItem onClick={handleCopyMarkdown}>
                      <Copy className="h-3.5 w-3.5" />
                      <span>复制 Markdown 源码</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={handleCopyRichHtml}>
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>复制为富文本 (飞书/Notion/Word)</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={handleCopyPlainText}>
                      <FileText className="h-3.5 w-3.5" />
                      <span>复制为纯文本</span>
                    </DropdownMenuItem>
                    {completedCount > 1 && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onClick={() => handleBatchExportZip()}>
                          <Archive className="h-3.5 w-3.5" />
                          <span>打包全部已完成文档 (.zip)</span>
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>

                {/* Document More Actions Dropdown */}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon-sm">
                      <MoreHorizontal className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-48">
                    <DropdownMenuItem onClick={() => handleTogglePin(selectedTask)}>
                      <Pin className="h-3.5 w-3.5" />
                      <span>{selectedTask.pinned ? "取消星标置顶" : "星标置顶文档"}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => handleCleanup("smart_all")}>
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>一键智能排版精修</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={handleRestoreOriginal}>
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>还原为初始转换结果</span>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onClick={() => handleRetryTask(selectedTask.task_id, "markitdown")}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>改用 MarkItDown 重转</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => handleRetryTask(selectedTask.task_id, "docling")}
                    >
                      <Cpu className="h-3.5 w-3.5" />
                      <span>改用 Docling 重转</span>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      destructive
                      onClick={() => handleDeleteTask(selectedTask.task_id)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>删除此文档</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            )}

            {isEnterpriseServer && user?.role === "admin" && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="subtle"
                    size="sm"
                    onClick={() => setAdminConsoleOpen(true)}
                    className="h-7.5 gap-1.5 border border-primary/20 bg-primary/10 text-primary hover:bg-primary/15"
                  >
                    <ShieldCheck className="h-3.5 w-3.5" />
                    <span className="hidden md:inline">管理后台</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>打开企业管理员控制台（总览 / 用户 / VLM / 审计）</TooltipContent>
              </Tooltip>
            )}

            <Button
              variant="ghost"
              size="icon-sm"
              onClick={toggleQuickTheme}
              title="切换浅色 / 深色外观"
            >
              {effectiveDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </Button>

            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => setSettingsOpen(true)}
              title={
                vaultExportEnabled
                  ? "服务、VLM 模型与 Obsidian 知识库设置"
                  : "服务与 AI 视觉 (VLM) 设置"
              }
            >
              <Settings className="h-4 w-4" />
            </Button>

            {/* Enterprise Multi-User Account Dropdown */}
            {isEnterpriseServer && user && (
              <DropdownMenu
                onOpenChange={(open) => {
                  if (open) refreshUserProfileQuietly();
                }}
              >
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="inline-flex h-7.5 items-center gap-1.5 rounded-full border border-border bg-card/90 pl-1 pr-2 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-accent"
                    title={`${user.display_name} (@${user.username})`}
                  >
                    <span className="flex h-5.5 w-5.5 items-center justify-center rounded-full bg-gradient-to-br from-primary to-[#5856d6] text-[10px] font-bold text-white">
                      {getUserInitials(user)}
                    </span>
                    <span className="hidden max-w-[96px] truncate sm:inline">
                      {user.display_name}
                    </span>
                    <ChevronDown className="h-3 w-3 text-muted-foreground" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-72 p-1.5">
                  <div className="rounded-lg bg-muted/45 px-3 py-2.5 space-y-2.5">
                    <div className="flex items-center gap-2.5">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-primary to-[#5856d6] text-xs font-bold text-white">
                        {getUserInitials(user)}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-foreground">
                            {user.display_name}
                          </span>
                          <Badge
                            variant={user.role === "admin" ? "default" : "secondary"}
                            className="px-1.5 py-0 text-[10px]"
                          >
                            {user.role === "admin" ? (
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
                        </div>
                        <div className="truncate text-[11px] text-muted-foreground">
                          @{user.username} · {user.email}
                        </div>
                      </div>
                    </div>

                    {/* Storage Quota Progress */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[10.5px]">
                        <span className="inline-flex items-center gap-1 text-muted-foreground">
                          <HardDrive className="h-3 w-3 text-primary" />
                          <span>存储配额</span>
                        </span>
                        <span className="font-mono text-foreground">
                          {formatBytes(user.storage_used_bytes)} / {user.storage_quota_mb} MB
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                        <div
                          style={{
                            width: `${Math.max(userStoragePct > 0 ? 3 : 0, userStoragePct)}%`,
                          }}
                          className={cn(
                            "h-full rounded-full transition-all duration-300",
                            userStoragePct >= 95
                              ? "bg-destructive"
                              : userStoragePct >= 80
                                ? "bg-warning"
                                : "bg-primary",
                          )}
                        />
                      </div>
                    </div>

                    {/* Daily Conversion Quota */}
                    <div className="flex items-center justify-between text-[10.5px]">
                      <span className="inline-flex items-center gap-1 text-muted-foreground">
                        <Zap className="h-3 w-3 text-primary" />
                        <span>今日转换额度</span>
                      </span>
                      <span className="font-mono text-foreground">
                        {user.today_task_count} / {user.daily_task_limit} 次
                      </span>
                    </div>
                  </div>

                  <DropdownMenuSeparator />

                  <DropdownMenuItem
                    onClick={() => {
                      refreshUserProfileQuietly();
                      setAccountModalTab("profile");
                      setAccountModalOpen(true);
                    }}
                  >
                    <UserCog className="h-3.5 w-3.5 text-primary" />
                    <span>账户与安全设置（改名 / 改密码）</span>
                  </DropdownMenuItem>

                  <DropdownMenuItem
                    onClick={() => {
                      setAccountModalTab("api-keys");
                      setAccountModalOpen(true);
                    }}
                  >
                    <KeyRound className="h-3.5 w-3.5 text-primary" />
                    <span>个人 API Key 管理</span>
                  </DropdownMenuItem>

                  <DropdownMenuItem
                    onClick={() => {
                      setAccountModalTab("shares");
                      setAccountModalOpen(true);
                    }}
                  >
                    <Share2 className="h-3.5 w-3.5 text-primary" />
                    <span>我的外部分享链接</span>
                  </DropdownMenuItem>

                  {user.role === "admin" && (
                    <DropdownMenuItem onClick={() => setAdminConsoleOpen(true)}>
                      <ShieldCheck className="h-3.5 w-3.5 text-primary" />
                      <span>企业管理员控制台</span>
                    </DropdownMenuItem>
                  )}

                  <DropdownMenuItem onClick={() => setSettingsOpen(true)}>
                    <Settings className="h-3.5 w-3.5" />
                    <span>服务器与 VLM 模型设置</span>
                  </DropdownMenuItem>

                  <DropdownMenuSeparator />

                  <DropdownMenuItem destructive onClick={handleLogout}>
                    <LogOut className="h-3.5 w-3.5" />
                    <span>退出登录</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            {selectedTask && selectedTask.status === "completed" && (
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant={inspectorOpen ? "subtle" : "ghost"}
                      size="icon-sm"
                      className="hidden xl:inline-flex"
                      onClick={() => setInspectorOpen((v) => !v)}
                    >
                      <PanelRight className="h-4 w-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {inspectorOpen ? "收起右侧检查器" : "展开右侧检查器（目录/属性/排版）"}
                  </TooltipContent>
                </Tooltip>

                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="xl:hidden"
                  onClick={() => setMobileInspectorOpen(true)}
                  title="打开目录与排版面板"
                >
                  <SlidersHorizontal className="h-4 w-4" />
                </Button>
              </>
            )}
          </div>
        </header>

        {/* ============================================================ */}
        {/* Main 3-Pane Workspace                                        */}
        {/* ============================================================ */}
        <div className="flex flex-1 min-h-0 min-w-0 overflow-hidden">
          {/* Left Library Sidebar */}
          {!sidebarCollapsed && (
            <LibrarySidebar
              tasks={tasks}
              searchTasks={searchHits}
              searching={searching}
              selectedId={selectedId}
              onSelectTask={handleSelectTask}
              onOpenConvertHub={handleOpenConvertHub}
              onQuickUploadFiles={handleUploadFiles}
              uploading={uploading}
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              statusFilter={statusFilter}
              onStatusFilterChange={setStatusFilter}
              sortField={sortField}
              onSortFieldChange={setSortField}
              batchMode={batchMode}
              onBatchModeChange={setBatchMode}
              selectedTaskIds={selectedTaskIds}
              onToggleBatchSelect={toggleBatchSelect}
              onSelectAllBatch={setSelectedTaskIds}
              onBatchExportZip={handleBatchExportZip}
              onBatchDelete={handleBatchDelete}
              onTogglePin={handleTogglePin}
              onRenameTask={handleRenameTask}
              onRetryTask={handleRetryTask}
              onCancelTask={handleCancelTask}
              onDeleteTask={handleDeleteTask}
              onDownloadTaskMd={handleDownloadTaskFromSidebar}
              className="hidden md:flex"
            />
          )}

          {/* Mobile Library Full View */}
          {mobileTab === "library" && (
            <LibrarySidebar
              tasks={tasks}
              searchTasks={searchHits}
              searching={searching}
              selectedId={selectedId}
              onSelectTask={handleSelectTask}
              onOpenConvertHub={handleOpenConvertHub}
              onQuickUploadFiles={handleUploadFiles}
              uploading={uploading}
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              statusFilter={statusFilter}
              onStatusFilterChange={setStatusFilter}
              sortField={sortField}
              onSortFieldChange={setSortField}
              batchMode={batchMode}
              onBatchModeChange={setBatchMode}
              selectedTaskIds={selectedTaskIds}
              onToggleBatchSelect={toggleBatchSelect}
              onSelectAllBatch={setSelectedTaskIds}
              onBatchExportZip={handleBatchExportZip}
              onBatchDelete={handleBatchDelete}
              onTogglePin={handleTogglePin}
              onRenameTask={handleRenameTask}
              onRetryTask={handleRetryTask}
              onCancelTask={handleCancelTask}
              onDeleteTask={handleDeleteTask}
              onDownloadTaskMd={handleDownloadTaskFromSidebar}
              className="flex w-full border-r-0 md:hidden"
            />
          )}

          {/* Center Canvas */}
          <main
            className={cn(
              "flex flex-1 flex-col min-h-0 min-w-0 overflow-hidden",
              mobileTab === "library" && "hidden md:flex",
            )}
          >
            {!selectedTask || mobileTab === "hub" ? (
              <ConvertHub
                engine={engine}
                onEngineChange={setEngine}
                options={conversionOptions}
                onOptionsChange={setConversionOptions}
                config={config}
                onOpenSettings={() => setSettingsOpen(true)}
                health={health}
                uploading={uploading}
                onUploadFiles={handleUploadFiles}
                onConvertSnippet={handleConvertSnippet}
                onConvertUrl={handleConvertUrl}
                onLoadSample={handleLoadSample}
                tasks={tasks}
                onSelectTask={handleSelectTask}
              />
            ) : selectedTask.status === "queued" || selectedTask.status === "processing" ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/12 text-primary">
                  <Loader2 className="h-7 w-7 animate-spin" />
                </div>
                <div className="space-y-1">
                  <h2 className="text-base font-semibold text-foreground">
                    正在使用 {selectedTask.engine_requested} 解析「{selectedTask.filename}」
                  </h2>
                  <p className="text-xs font-medium text-primary">
                    {selectedTask.progress_stage || "准备解析环境"} · {selectedTask.progress_pct ?? 0}%
                  </p>
                </div>
                <div className="w-full max-w-sm space-y-2">
                  <div className="h-2 w-full overflow-hidden rounded-full bg-secondary">
                    <div
                      style={{ width: `${Math.max(6, selectedTask.progress_pct ?? 6)}%` }}
                      className="h-full rounded-full bg-primary transition-all duration-300"
                    />
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    实时进度流已连接，完成后将自动展示结构化 Markdown 与提取的文档插图
                  </p>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => handleCancelTask(selectedTask.task_id)}
                >
                  <XCircle className="h-3.5 w-3.5 text-destructive" />
                  <span>取消此任务</span>
                </Button>
              </div>
            ) : selectedTask.status === "failed" || selectedTask.status === "cancelled" ? (
              <div className="flex flex-1 flex-col items-center justify-center p-6">
                <div className="w-full max-w-lg rounded-2xl border border-border bg-card p-6 space-y-4 shadow-card">
                  <div className="space-y-1">
                    {selectedTask.status === "cancelled" ? (
                      <Badge variant="secondary" className="gap-1">
                        <Ban className="h-3 w-3" />
                        任务已取消
                      </Badge>
                    ) : (
                      <Badge variant="destructive">转换失败</Badge>
                    )}
                    <h3 className="text-base font-semibold text-foreground">
                      {selectedTask.filename}
                    </h3>
                  </div>
                  <pre className="max-h-48 overflow-auto rounded-xl bg-muted/60 p-3 font-mono text-xs text-destructive whitespace-pre-wrap">
                    {selectedTask.error || "未知解析错误"}
                  </pre>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      onClick={() => handleRetryTask(selectedTask.task_id)}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>原引擎重试</span>
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => handleRetryTask(selectedTask.task_id, "markitdown")}
                    >
                      <span>改用 MarkItDown 重试</span>
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => handleRetryTask(selectedTask.task_id, "docling")}
                    >
                      <span>改用 Docling 重试</span>
                    </Button>
                  </div>
                </div>
              </div>
            ) : workspaceMode === "read" ? (
              /* ======================================================== */
              /* Mode 1: Clean Apple-style Reader                         */
              /* ======================================================== */
              <div
                ref={previewScrollRef}
                className="flex-1 overflow-y-auto px-5 py-7 sm:px-10 sm:py-9"
              >
                <div
                  style={{
                    maxWidth:
                      config.typography.width === "compact"
                        ? "660px"
                        : config.typography.width === "wide"
                          ? "980px"
                          : "780px",
                  }}
                  className="mx-auto mb-6 flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-4"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    {(() => {
                      const vis = getFileTypeVisual(selectedTask.filename);
                      const Icon = vis.icon;
                      return (
                        <div
                          className={cn(
                            "flex h-8 w-8 shrink-0 items-center justify-center rounded-xl",
                            vis.bg,
                          )}
                        >
                          <Icon className="h-4 w-4" />
                        </div>
                      );
                    })()}
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold text-foreground">
                        {selectedTask.filename}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span>引擎：{selectedTask.engine_used || selectedTask.engine_requested}</span>
                        <span>·</span>
                        <span>{formatBytes(selectedTask.file_size)}</span>
                        <span>·</span>
                        <span>耗时 {formatDuration(selectedTask.duration_ms)}</span>
                        <span>·</span>
                        <span>{stats.words.toLocaleString()} 词</span>
                        {selectedTask.assets && selectedTask.assets.length > 0 && (
                          <>
                            <span>·</span>
                            <span>{selectedTask.assets.length} 张插图</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="subtle"
                      size="xs"
                      onClick={() => handleCleanup("smart_all")}
                      className="text-primary"
                    >
                      <Sparkles className="h-3 w-3" />
                      <span>一键排版精修</span>
                    </Button>
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={() => switchWorkspaceMode("edit")}
                    >
                      <Code2 className="h-3 w-3" />
                      <span>微调源码</span>
                    </Button>
                  </div>
                </div>

                <MarkdownPreview
                  markdown={draftMarkdown}
                  typography={config.typography}
                  articleRef={previewArticleRef}
                  config={config}
                  taskId={selectedTask.task_id}
                  streamTicket={activeStreamTicket}
                  onAnalyzeAsset={handleAnalyzeAsset}
                />
              </div>
            ) : workspaceMode === "edit" ? (
              /* ======================================================== */
              /* Mode 2: Lazy-loaded CodeMirror 6 + Sync Split + A/B Diff */
              /* ======================================================== */
              <Suspense fallback={<EditorLoadingFallback />}>
                <MarkdownEditor
                  value={draftMarkdown}
                  originalValue={selectedTask.original_markdown ?? selectedTask.markdown}
                  engineUsed={selectedTask.engine_used}
                  engineResults={selectedTask.engine_results}
                  onChange={(next) => {
                    setDraftMarkdown(next);
                    setDirty(true);
                  }}
                  onCleanup={handleCleanup}
                  onRestoreOriginal={handleRestoreOriginal}
                  onRetryOtherEngine={(eng) => handleRetryTask(selectedTask.task_id, eng)}
                  subMode={editSubMode}
                  onSubModeChange={setEditSubMode}
                  syncScroll={syncScroll}
                  onSyncScrollChange={setSyncScroll}
                  dark={effectiveDark}
                  typography={config.typography}
                  config={config}
                  taskId={selectedTask.task_id}
                  streamTicket={activeStreamTicket}
                  onAnalyzeAsset={handleAnalyzeAsset}
                />
              </Suspense>
            ) : (
              /* ======================================================== */
              /* Mode 3: Side-by-Side Source Proofread (PDF/DOCX/XLSX/IMG)*/
              /* ======================================================== */
              <div
                ref={compareContainerRef}
                className="flex flex-1 flex-col md:flex-row min-h-0 min-w-0 overflow-hidden"
              >
                <div
                  style={{ flexBasis: `${sourceWidthPct}%` }}
                  className="flex flex-col min-h-[240px] min-w-[260px] shrink-0 overflow-hidden border-b md:border-b-0 border-border"
                >
                  <SourceViewer
                    config={config}
                    taskId={selectedTask.task_id}
                    filename={selectedTask.filename}
                    streamTicket={activeStreamTicket}
                  />
                </div>

                {/* Draggable Resizer */}
                <div
                  title="拖动调节源文件与 Markdown 校对区宽度"
                  onMouseDown={() => {
                    resizingRef.current = true;
                    document.body.style.cursor = "col-resize";
                  }}
                  className="hidden md:block w-1.5 shrink-0 cursor-col-resize bg-border/80 transition-colors hover:bg-primary"
                />

                {/* Right Pane in Proofread Mode */}
                <div className="flex flex-1 flex-col min-h-0 min-w-0 overflow-hidden bg-background">
                  <div className="flex items-center justify-between border-b border-border bg-toolbar/70 px-3.5 py-1.5 text-xs">
                    <span className="font-medium text-muted-foreground">
                      Markdown 校对区
                    </span>
                    <div className="inline-flex rounded-lg bg-secondary p-0.5 text-xs">
                      <button
                        type="button"
                        onClick={() => setProofreadRightMode("preview")}
                        className={cn(
                          "rounded-[6px] px-2.5 py-0.5 font-medium transition-all",
                          proofreadRightMode === "preview"
                            ? "bg-card text-foreground shadow-2xs"
                            : "text-muted-foreground",
                        )}
                      >
                        渲染预览
                      </button>
                      <button
                        type="button"
                        onClick={() => setProofreadRightMode("edit")}
                        className={cn(
                          "rounded-[6px] px-2.5 py-0.5 font-medium transition-all",
                          proofreadRightMode === "edit"
                            ? "bg-card text-foreground shadow-2xs"
                            : "text-muted-foreground",
                        )}
                      >
                        源码微调
                      </button>
                    </div>
                  </div>

                  {proofreadRightMode === "preview" ? (
                    <div className="flex-1 overflow-y-auto px-6 py-6">
                      <MarkdownPreview
                        markdown={draftMarkdown}
                        typography={config.typography}
                        articleRef={previewArticleRef}
                        config={config}
                        taskId={selectedTask.task_id}
                        streamTicket={activeStreamTicket}
                        onAnalyzeAsset={handleAnalyzeAsset}
                      />
                    </div>
                  ) : (
                    <Suspense fallback={<EditorLoadingFallback />}>
                      <MarkdownEditor
                        value={draftMarkdown}
                        originalValue={selectedTask.original_markdown ?? selectedTask.markdown}
                        engineUsed={selectedTask.engine_used}
                        engineResults={selectedTask.engine_results}
                        onChange={(next) => {
                          setDraftMarkdown(next);
                          setDirty(true);
                        }}
                        onCleanup={handleCleanup}
                        onRestoreOriginal={handleRestoreOriginal}
                        onRetryOtherEngine={(eng) => handleRetryTask(selectedTask.task_id, eng)}
                        subMode="editor"
                        onSubModeChange={() => {}}
                        syncScroll={syncScroll}
                        onSyncScrollChange={setSyncScroll}
                        dark={effectiveDark}
                        typography={config.typography}
                        config={config}
                        taskId={selectedTask.task_id}
                        streamTicket={activeStreamTicket}
                        onAnalyzeAsset={handleAnalyzeAsset}
                      />
                    </Suspense>
                  )}
                </div>
              </div>
            )}
          </main>

          {/* Right Inspector Rail (Desktop XL) */}
          {selectedTask &&
            selectedTask.status === "completed" &&
            inspectorOpen &&
            mobileTab !== "hub" && (
              <InspectorPanel
                tab={inspectorTab}
                onTabChange={setInspectorTab}
                toc={toc}
                activeHeadingId={activeHeadingId}
                onSelectHeading={scrollToHeading}
                stats={stats}
                task={selectedTask}
                typography={config.typography}
                onTypographyChange={setTypography}
                onCleanup={handleCleanup}
                onRestoreOriginal={handleRestoreOriginal}
                onRetryEngine={(eng) => handleRetryTask(selectedTask.task_id, eng)}
                className="hidden xl:flex"
              />
            )}
        </div>

        {/* ============================================================ */}
        {/* Desktop Status Bar                                           */}
        {/* ============================================================ */}
        <footer className="hidden md:flex h-7 shrink-0 items-center justify-between border-t border-border bg-toolbar/80 glass px-3.5 text-[11px] text-muted-foreground select-none">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="inline-flex items-center gap-1.5 hover:text-foreground"
            >
              <span
                className={cn(
                  "h-2 w-2 rounded-full",
                  healthOnline ? "bg-success" : "bg-destructive",
                )}
              />
              <span className="font-medium">
                {healthOnline
                  ? isEnterpriseServer
                    ? `企业服务端 (${config.baseUrl})`
                    : config.mode === "local"
                      ? "本机服务已连接"
                      : `远程节点 (${config.baseUrl})`
                  : "后端服务未连接"}
              </span>
            </button>

            {health && (
              <>
                <span>·</span>
                <span>
                  v{health.version || "3.0"} ·{" "}
                  {health.engines.docling ? "MarkItDown + Docling 双引擎" : "MarkItDown"}
                  {config.vlmEnabled ? ` + VLM (${config.vlmModel})` : ""}
                </span>
              </>
            )}

            <button
              type="button"
              onClick={() => refreshServer(false)}
              className="inline-flex items-center gap-1 hover:text-foreground"
              title="刷新任务列表"
            >
              <RefreshCw className="h-3 w-3" />
              <span>刷新</span>
            </button>
          </div>

          <div className="flex items-center gap-3">
            {selectedTask && selectedTask.status === "completed" && (
              <>
                <span>{stats.words.toLocaleString()} 词</span>
                <span>·</span>
                <span>{stats.chars.toLocaleString()} 字符</span>
                <span>·</span>
                <span>{stats.lines} 行</span>
                <span>·</span>
                <span className="inline-flex items-center gap-1">
                  {saving ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin text-primary" />
                      <span>正在同步...</span>
                    </>
                  ) : dirty ? (
                    <span className="text-warning">未保存修改</span>
                  ) : (
                    <>
                      <Check className="h-3 w-3 text-success" />
                      <span>已同步</span>
                    </>
                  )}
                </span>
              </>
            )}
          </div>
        </footer>

        {/* ============================================================ */}
        {/* iOS / Mobile Bottom Tab Bar (with safe-area-inset-bottom)     */}
        {/* ============================================================ */}
        <nav
          className={cn(
            "grid border-t border-border bg-toolbar/90 glass px-2 py-1 safe-bottom md:hidden",
            isEnterpriseServer && user ? "grid-cols-5" : "grid-cols-4",
          )}
        >
          <button
            type="button"
            onClick={handleOpenConvertHub}
            className={cn(
              "flex flex-col items-center justify-center gap-0.5 py-1 text-[11px] font-medium",
              mobileTab === "hub" || !selectedTask
                ? "text-primary"
                : "text-muted-foreground",
            )}
          >
            <Layers className="h-4 w-4" />
            <span>转换中心</span>
          </button>

          <button
            type="button"
            onClick={() => setMobileTab("library")}
            className={cn(
              "flex flex-col items-center justify-center gap-0.5 py-1 text-[11px] font-medium",
              mobileTab === "library" ? "text-primary" : "text-muted-foreground",
            )}
          >
            <FolderOpen className="h-4 w-4" />
            <span>文档库 ({tasks.length})</span>
          </button>

          <button
            type="button"
            onClick={() => {
              if (!selectedTask && tasks.length > 0) {
                setSelectedId(tasks[0].task_id);
              }
              setMobileTab("workspace");
            }}
            className={cn(
              "flex flex-col items-center justify-center gap-0.5 py-1 text-[11px] font-medium",
              mobileTab === "workspace" && selectedTask
                ? "text-primary"
                : "text-muted-foreground",
            )}
          >
            <Eye className="h-4 w-4" />
            <span>阅读器</span>
          </button>

          {isEnterpriseServer && user && (
            <button
              type="button"
              onClick={() => {
                refreshUserProfileQuietly();
                setAccountModalOpen(true);
              }}
              className="flex flex-col items-center justify-center gap-0.5 py-1 text-[11px] font-medium text-muted-foreground"
            >
              <User className="h-4 w-4" />
              <span>账户</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="flex flex-col items-center justify-center gap-0.5 py-1 text-[11px] font-medium text-muted-foreground"
          >
            <Settings className="h-4 w-4" />
            <span>设置</span>
          </button>
        </nav>

        {/* Mobile / Tablet Inspector Sheet Dialog */}
        <Dialog open={mobileInspectorOpen} onOpenChange={setMobileInspectorOpen}>
          <DialogContent className="max-w-md p-0 overflow-hidden max-h-[82vh] flex flex-col">
            <DialogHeader className="px-4 pt-4 pb-0">
              <DialogTitle className="text-sm">文档检查器（目录 / 属性 / 排版清洗）</DialogTitle>
            </DialogHeader>
            {selectedTask && (
              <InspectorPanel
                tab={inspectorTab}
                onTabChange={setInspectorTab}
                toc={toc}
                activeHeadingId={activeHeadingId}
                onSelectHeading={scrollToHeading}
                stats={stats}
                task={selectedTask}
                typography={config.typography}
                onTypographyChange={setTypography}
                onCleanup={handleCleanup}
                onRestoreOriginal={handleRestoreOriginal}
                onRetryEngine={(eng) => handleRetryTask(selectedTask.task_id, eng)}
                className="w-full border-l-0 flex-1"
              />
            )}
          </DialogContent>
        </Dialog>

        {/* Command Palette (⌘K / Ctrl+K) */}
        <CommandPalette
          open={commandOpen}
          onOpenChange={setCommandOpen}
          config={config}
          tasks={tasks}
          selectedTask={selectedTask}
          onSelectTask={handleSelectTask}
          onNewConversion={handleOpenConvertHub}
          onLoadSample={handleLoadSample}
          onSwitchMode={switchWorkspaceMode}
          onCleanup={handleCleanup}
          onCopyMarkdown={handleCopyMarkdown}
          onExportMd={handleExportMd}
          onExportHtml={handleExportHtml}
          onExportToVault={handleExportToVault}
          vaultExportEnabled={vaultExportEnabled}
          onToggleTheme={toggleQuickTheme}
          onOpenSettings={() => setSettingsOpen(true)}
          dark={effectiveDark}
        />

        {/* Enterprise Account, API Keys & My Shares Modal */}
        {isEnterpriseServer && user && (
          <AccountModal
            key={`account:${config.baseUrl}:${user.id}`}
            open={accountModalOpen}
            config={config}
            user={user}
            initialTab={accountModalTab}
            onUserUpdated={setUser}
            onLogout={handleLogout}
            onClose={() => setAccountModalOpen(false)}
          />
        )}

        {/* Document Read-Only External Share Modal */}
        {isEnterpriseServer && selectedTask && selectedTask.status === "completed" && (
          <ShareModal
            key={`share:${config.baseUrl}:${selectedTask.task_id}`}
            open={shareModalOpen}
            config={config}
            task={selectedTask}
            onClose={() => setShareModalOpen(false)}
          />
        )}

        {/* Enterprise Admin Console Modal */}
        {isEnterpriseServer && user?.role === "admin" && (
          <AdminConsoleModal
            key={`admin:${config.baseUrl}:${user.id}`}
            open={adminConsoleOpen}
            config={config}
            currentUser={user}
            onCurrentUserUpdated={setUser}
            onSettingsUpdated={() => {
              fetchHealth(config)
                .then((h) => setHealth(h))
                .catch(() => {});
            }}
            onClose={() => setAdminConsoleOpen(false)}
          />
        )}

        {/* Settings Modal (Server + VLM + Obsidian Vault) */}
        <SettingsModal
          open={settingsOpen}
          config={config}
          health={health}
          onSave={(next) => {
            const urlChanged =
              normalizeBaseUrl(next.baseUrl) !== normalizeBaseUrl(config.baseUrl);
            if (urlChanged) {
              resetWorkspaceState();
              syncServerBaseUrl(next.baseUrl);
              setAuthBootstrapping(true);
            }
            setConfig(next);
            setEngine(next.defaultEngine);
            toast.success("设置已保存并应用");
          }}
          onClose={() => setSettingsOpen(false)}
        />
      </div>
    </TooltipProvider>
  );
}

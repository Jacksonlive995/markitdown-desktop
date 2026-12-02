import { create } from "zustand";
import type { UserPublic } from "../types";

const AUTH_SESSIONS_STORAGE_KEY = "markitdown_v4_auth_sessions";
const CONFIG_STORAGE_KEY = "markitdown_v1_config";
const DEFAULT_BASE_URL = "http://127.0.0.1:8000";

function normalizeServerBaseUrl(url?: string | null): string {
  return (url || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
}

function readInitialBaseUrl(): string {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { baseUrl?: string };
      if (parsed.baseUrl) {
        return normalizeServerBaseUrl(parsed.baseUrl);
      }
    }
  } catch {
    // ignore storage read errors
  }
  return DEFAULT_BASE_URL;
}

interface PersistedAuthSession {
  accessToken: string | null;
  refreshToken: string | null;
  user: UserPublic | null;
  streamTicket: string | null;
  streamTicketExpiresAt: number | null;
}

type SessionStoreMap = Record<string, PersistedAuthSession>;

const EMPTY_SESSION: PersistedAuthSession = {
  accessToken: null,
  refreshToken: null,
  user: null,
  streamTicket: null,
  streamTicketExpiresAt: null,
};

function loadSessionMap(): SessionStoreMap {
  try {
    const raw = localStorage.getItem(AUTH_SESSIONS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return parsed as SessionStoreMap;
    }
  } catch {
    // ignore malformed storage
  }
  return {};
}

function saveSessionMap(map: SessionStoreMap): void {
  try {
    localStorage.setItem(AUTH_SESSIONS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function readSessionForServer(baseUrl: string): PersistedAuthSession {
  const key = normalizeServerBaseUrl(baseUrl);
  const map = loadSessionMap();
  const entry = map[key];
  if (!entry) return { ...EMPTY_SESSION };

  const now = Date.now();
  const ticketValid =
    Boolean(entry.streamTicket) &&
    typeof entry.streamTicketExpiresAt === "number" &&
    entry.streamTicketExpiresAt > now + 5_000;

  return {
    accessToken: entry.accessToken ?? null,
    refreshToken: entry.refreshToken ?? null,
    user: entry.user ?? null,
    streamTicket: ticketValid ? entry.streamTicket : null,
    streamTicketExpiresAt: ticketValid ? entry.streamTicketExpiresAt : null,
  };
}

function persistSessionForServer(baseUrl: string, session: PersistedAuthSession): void {
  const key = normalizeServerBaseUrl(baseUrl);
  const map = loadSessionMap();
  if (!session.accessToken && !session.refreshToken && !session.user) {
    delete map[key];
  } else {
    map[key] = session;
  }
  saveSessionMap(map);
}

export interface SetSessionInput {
  accessToken: string;
  refreshToken: string;
  user: UserPublic;
  baseUrl?: string;
}

interface AuthState {
  serverBaseUrl: string;
  accessToken: string | null;
  refreshToken: string | null;
  user: UserPublic | null;
  streamTicket: string | null;
  streamTicketExpiresAt: number | null;
  sessionVersions: Record<string, number>;

  syncServerBaseUrl: (baseUrl: string) => void;
  setSession: (input: SetSessionInput) => void;
  clearSession: (baseUrl?: string) => void;
  setUser: (user: UserPublic | null) => void;
  setStreamTicket: (ticket: string, expiresInSeconds: number, baseUrl?: string) => void;
  clearStreamTicket: () => void;
  getSessionForServer: (baseUrl: string) => PersistedAuthSession;
  getSessionVersion: (baseUrl?: string) => number;
}

const initialBaseUrl = readInitialBaseUrl();
const initialSession = readSessionForServer(initialBaseUrl);

export const useAuthStore = create<AuthState>((set, get) => ({
  serverBaseUrl: initialBaseUrl,
  accessToken: initialSession.accessToken,
  refreshToken: initialSession.refreshToken,
  user: initialSession.user,
  streamTicket: initialSession.streamTicket,
  streamTicketExpiresAt: initialSession.streamTicketExpiresAt,
  sessionVersions: {},

  syncServerBaseUrl: (baseUrl) => {
    const normalized = normalizeServerBaseUrl(baseUrl);
    if (get().serverBaseUrl === normalized) return;
    const loaded = readSessionForServer(normalized);
    set({
      serverBaseUrl: normalized,
      accessToken: loaded.accessToken,
      refreshToken: loaded.refreshToken,
      user: loaded.user,
      streamTicket: loaded.streamTicket,
      streamTicketExpiresAt: loaded.streamTicketExpiresAt,
    });
  },

  setSession: ({ accessToken, refreshToken, user, baseUrl }) => {
    const state = get();
    const targetUrl = normalizeServerBaseUrl(baseUrl ?? state.serverBaseUrl);
    const sameUser = state.serverBaseUrl === targetUrl && state.user?.id === user.id;
    const now = Date.now();
    const keepTicket =
      sameUser &&
      Boolean(state.streamTicket) &&
      typeof state.streamTicketExpiresAt === "number" &&
      state.streamTicketExpiresAt > now + 15_000;

    const nextSession: PersistedAuthSession = {
      accessToken,
      refreshToken,
      user,
      streamTicket: keepTicket ? state.streamTicket : null,
      streamTicketExpiresAt: keepTicket ? state.streamTicketExpiresAt : null,
    };

    persistSessionForServer(targetUrl, nextSession);
    const nextVersion = (state.sessionVersions[targetUrl] ?? 0) + 1;
    const nextVersions = { ...state.sessionVersions, [targetUrl]: nextVersion };

    if (targetUrl === state.serverBaseUrl) {
      set({ ...nextSession, sessionVersions: nextVersions });
    } else {
      set({ sessionVersions: nextVersions });
    }
  },

  clearSession: (baseUrl) => {
    const state = get();
    const targetUrl = normalizeServerBaseUrl(baseUrl ?? state.serverBaseUrl);
    persistSessionForServer(targetUrl, { ...EMPTY_SESSION });
    const nextVersion = (state.sessionVersions[targetUrl] ?? 0) + 1;
    const nextVersions = { ...state.sessionVersions, [targetUrl]: nextVersion };
    if (targetUrl === state.serverBaseUrl) {
      set({ ...EMPTY_SESSION, sessionVersions: nextVersions });
    } else {
      set({ sessionVersions: nextVersions });
    }
  },

  setUser: (user) => {
    const state = get();
    const nextSession: PersistedAuthSession = {
      accessToken: state.accessToken,
      refreshToken: state.refreshToken,
      user,
      streamTicket: state.streamTicket,
      streamTicketExpiresAt: state.streamTicketExpiresAt,
    };
    persistSessionForServer(state.serverBaseUrl, nextSession);
    set({ user });
  },

  setStreamTicket: (ticket, expiresInSeconds, baseUrl) => {
    const state = get();
    const targetUrl = normalizeServerBaseUrl(baseUrl ?? state.serverBaseUrl);
    const expiresAt = Date.now() + Math.max(15, expiresInSeconds) * 1000;

    if (targetUrl === state.serverBaseUrl) {
      const nextSession: PersistedAuthSession = {
        accessToken: state.accessToken,
        refreshToken: state.refreshToken,
        user: state.user,
        streamTicket: ticket,
        streamTicketExpiresAt: expiresAt,
      };
      persistSessionForServer(targetUrl, nextSession);
      set({
        streamTicket: ticket,
        streamTicketExpiresAt: expiresAt,
      });
    } else {
      const existing = readSessionForServer(targetUrl);
      persistSessionForServer(targetUrl, {
        ...existing,
        streamTicket: ticket,
        streamTicketExpiresAt: expiresAt,
      });
    }
  },

  clearStreamTicket: () => {
    const state = get();
    const nextSession: PersistedAuthSession = {
      accessToken: state.accessToken,
      refreshToken: state.refreshToken,
      user: state.user,
      streamTicket: null,
      streamTicketExpiresAt: null,
    };
    persistSessionForServer(state.serverBaseUrl, nextSession);
    set({
      streamTicket: null,
      streamTicketExpiresAt: null,
    });
  },

  getSessionForServer: (baseUrl) => readSessionForServer(baseUrl),
  getSessionVersion: (baseUrl) => {
    const state = get();
    const key = normalizeServerBaseUrl(baseUrl ?? state.serverBaseUrl);
    return state.sessionVersions[key] ?? 0;
  },
}));

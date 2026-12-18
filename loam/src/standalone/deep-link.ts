import { listen } from "@tauri-apps/api/event";
import { log } from "@freqhole/reliquary/utils";
import { dispatch, isTauriMode } from "../p2p/tauri-transport";

export const DEEP_LINK_EVENT = "skein-deep-link";
export const MAX_DEEP_LINK_TOKEN_LENGTH = 8192;

export type SkeinDeepLink = { kind: "open"; token: string };

export interface DeepLinkHandlers {
  open?: (token: string) => void;
}

export interface DeepLinkRuntime {
  isTauri: () => boolean;
  listen: (handler: (url: string) => void) => Promise<() => void>;
  takePending: () => Promise<string[]>;
  warn: (...args: unknown[]) => void;
}

export function parseSkeinUrl(input: string): SkeinDeepLink | null {
  const match = /^skein:\/\/o\/([A-Za-z0-9_-]+)\/?(?:[?#].*)?$/i.exec(input.trim());
  if (!match || match[1].length > MAX_DEEP_LINK_TOKEN_LENGTH) return null;
  return { kind: "open", token: match[1] };
}

export function routeSkeinUrl(
  url: string,
  handlers: DeepLinkHandlers,
  warn: (...args: unknown[]) => void = console.warn,
): boolean {
  const link = parseSkeinUrl(url);
  if (!link || !handlers.open) return false;
  try {
    handlers.open(link.token);
    return true;
  } catch (error) {
    warn("failed to handle deep link", error);
    return false;
  }
}

export async function startSkeinDeepLinks(
  runtime: DeepLinkRuntime,
  handlers: DeepLinkHandlers,
): Promise<() => void> {
  if (!runtime.isTauri()) return () => {};
  const buffered: string[] = [];
  let ready = false;
  const route = (url: string) => routeSkeinUrl(url, handlers, runtime.warn);
  const unlisten = await runtime.listen((url) => {
    if (ready) route(url);
    else buffered.push(url);
  });
  try {
    for (const url of await runtime.takePending()) route(url);
  } catch (error) {
    runtime.warn("failed to take pending deep links", error);
  }
  for (const url of buffered) route(url);
  ready = true;
  return unlisten;
}

function showNotice(token: string): void {
  if (typeof document === "undefined" || !document.body) return;
  document.getElementById("skein-deep-link-notice")?.remove();
  const notice = document.createElement("div");
  notice.id = "skein-deep-link-notice";
  notice.textContent = `open link received: ${token.slice(0, 24)}…`;
  Object.assign(notice.style, {
    position: "fixed", bottom: "24px", right: "24px", zIndex: "99999",
    padding: "12px 16px", background: "#222", color: "#fff",
    borderRadius: "8px",
  });
  document.body.appendChild(notice);
  setTimeout(() => notice.remove(), 8000);
}

export async function initSkeinDeepLinks(): Promise<() => void> {
  const runtime: DeepLinkRuntime = {
    isTauri: isTauriMode,
    listen: (handler) => listen<{ url?: unknown }>(DEEP_LINK_EVENT, (event) => {
      if (typeof event.payload?.url === "string") handler(event.payload.url);
    }),
    takePending: async () => {
      const result: unknown = await dispatch("take_pending_deep_links");
      return Array.isArray(result) ? result.filter((item): item is string => typeof item === "string") : [];
    },
    warn: (...args) => console.warn(...args),
  };
  try {
    return await startSkeinDeepLinks(runtime, {
      open: (token) => {
        log.debug("deep-link", "received skein open link");
        showNotice(token);
      },
    });
  } catch (error) {
    runtime.warn("failed to initialize deep links", error);
    return () => {};
  }
}

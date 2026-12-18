// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@freqhole/reliquary/utils", () => ({ log: { debug: vi.fn() } }));
vi.mock("../p2p/tauri-transport", () => ({ dispatch: vi.fn(), isTauriMode: vi.fn() }));

import { listen } from "@tauri-apps/api/event";
import { log } from "@freqhole/reliquary/utils";
import { dispatch, isTauriMode } from "../p2p/tauri-transport";
import {
  DEEP_LINK_EVENT,
  initSkeinDeepLinks,
  MAX_DEEP_LINK_TOKEN_LENGTH,
  parseSkeinUrl,
  routeSkeinUrl,
  startSkeinDeepLinks,
  type DeepLinkRuntime,
} from "./deep-link";

describe("parseSkeinUrl", () => {
  it.each([
    ["skein://o/abc_-", "abc_-"],
    [" SKEIN://O/Az09/?x=1#hi ", "Az09"],
    ["skein://o/token#fragment", "token"],
  ])("parses %s", (url, token) => {
    expect(parseSkeinUrl(url)).toEqual({ kind: "open", token });
  });

  it.each([
    "", "http://o/abc", "skein://x/abc", "skein://o/", "skein://o/a/b",
    "skein://o/a%20b", "skein://o/a+b", "skein://o/a=bc", "skein://o/a b",
  ])("rejects %s", (url) => {
    expect(parseSkeinUrl(url)).toBeNull();
  });

  it("enforces the token length limit", () => {
    expect(parseSkeinUrl(`skein://o/${"a".repeat(MAX_DEEP_LINK_TOKEN_LENGTH)}`)?.token)
      .toHaveLength(MAX_DEEP_LINK_TOKEN_LENGTH);
    expect(parseSkeinUrl(`skein://o/${"a".repeat(MAX_DEEP_LINK_TOKEN_LENGTH + 1)}`)).toBeNull();
  });
});

describe("routeSkeinUrl", () => {
  it("routes valid links and ignores unhandled links", () => {
    const open = vi.fn();
    expect(routeSkeinUrl("skein://o/token", { open })).toBe(true);
    expect(open).toHaveBeenCalledWith("token");
    expect(routeSkeinUrl("invalid", { open })).toBe(false);
    expect(routeSkeinUrl("skein://o/token", {})).toBe(false);
  });

  it("warns and returns false if the handler throws", () => {
    const warn = vi.fn();
    expect(routeSkeinUrl("skein://o/token", { open: () => { throw new Error("failed"); } }, warn)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("startSkeinDeepLinks", () => {
  it("does nothing outside Tauri", async () => {
    const runtime: DeepLinkRuntime = { isTauri: () => false, listen: vi.fn(), takePending: vi.fn(), warn: vi.fn() };
    const unlisten = await startSkeinDeepLinks(runtime, {});
    unlisten();
    expect(runtime.listen).not.toHaveBeenCalled();
    expect(runtime.takePending).not.toHaveBeenCalled();
  });

  it("listens before taking pending links and routes buffered live links afterward", async () => {
    const order: string[] = [];
    let receive: (url: string) => void = () => {};
    const unlisten = vi.fn();
    const runtime: DeepLinkRuntime = {
      isTauri: () => true,
      listen: async (handler) => { order.push("listen"); receive = handler; return unlisten; },
      takePending: async () => {
        order.push("take");
        receive("skein://o/live-during-take");
        return ["skein://o/first", "skein://o/second"];
      },
      warn: vi.fn(),
    };
    const stop = await startSkeinDeepLinks(runtime, { open: (token) => order.push(token) });
    receive("skein://o/live");
    expect(order).toEqual(["listen", "take", "first", "second", "live-during-take", "live"]);
    stop();
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it("continues routing live links if take fails", async () => {
    let receive: (url: string) => void = () => {};
    const warn = vi.fn();
    const open = vi.fn();
    await startSkeinDeepLinks({
      isTauri: () => true,
      listen: async (handler) => { receive = handler; return () => {}; },
      takePending: async () => { throw new Error("failed"); },
      warn,
    }, { open });
    receive("skein://o/live");
    expect(open).toHaveBeenCalledWith("live");
    expect(warn).toHaveBeenCalledOnce();
  });
});

it("connects the real runtime to the event and filters pending values", async () => {
  vi.mocked(isTauriMode).mockReturnValue(true);
  const stop = vi.fn();
  vi.mocked(listen).mockResolvedValue(stop);
  vi.mocked(dispatch).mockResolvedValue(["skein://o/pending", null, 3]);
  const unlisten = await initSkeinDeepLinks();
  expect(listen).toHaveBeenCalledWith(DEEP_LINK_EVENT, expect.any(Function));
  expect(dispatch).toHaveBeenCalledWith("take_pending_deep_links");
  expect(log.debug).toHaveBeenCalledOnce();
  unlisten();
  expect(stop).toHaveBeenCalledOnce();
});

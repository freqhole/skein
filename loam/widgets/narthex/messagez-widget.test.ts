import { afterEach, describe, expect, it, vi } from "vitest";
import { Container } from "pixi.js";
import { CanvasStore } from "../../src/canvas/canvas-store";
import { destroyBridge, initBridge } from "../../src/p2p/friendz-bridge";
import { createTestRepo } from "../../src/test-helpers/automerge-helpers";
import { messagezWidget, type MessagezTestHooks } from "./messagez-widget";

vi.mock("../../src/p2p/identity", () => ({
  getStoredIdentity: vi.fn(async () => ({ node_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })),
}));

vi.mock("pixi.js", async (importOriginal) => {
  const pixi = await importOriginal<typeof import("pixi.js")>();
  class TestText extends pixi.Container {
    text: string;
    style: { fill: number | string } = { fill: 0 };
    anchor = { set: () => {} };
    private textWidth: number;
    private textHeight = 18;

    constructor(options: { text: string }) {
      super();
      this.text = options.text;
      this.textWidth = Math.max(1, options.text.length * 7);
    }

    get width(): number {
      return this.textWidth;
    }

    set width(value: number) {
      this.textWidth = value;
    }

    get height(): number {
      return this.textHeight;
    }

    set height(value: number) {
      this.textHeight = value;
    }
  }
  return { ...pixi, Text: TestText };
});

const LOCAL = "a".repeat(64);
const REQUESTER = "b".repeat(64);
const SECOND_REQUESTER = "c".repeat(64);

function findContainerAt(
  root: Container,
  center: { x: number; y: number }
): Container | undefined {
  for (const child of root.children) {
    if (!(child instanceof Container)) continue;
    const nested = findContainerAt(child, center);
    if (nested) return nested;
    const position = child.getGlobalPosition();
    if (
      Math.abs(position.x + child.width / 2 - center.x) < 0.01 &&
      Math.abs(position.y + child.height / 2 - center.y) < 0.01 &&
      child.listeners("pointertap").length > 0
    ) {
      return child;
    }
  }
  return undefined;
}

describe("messagez knock actions", () => {
  afterEach(() => {
    destroyBridge();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps retries under one requester, ignores locally without a decision, and records rejection", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    const repo = createTestRepo();
    const store = CanvasStore.create(repo);
    store.setLocalNodeId(LOCAL);
    store.stampAdmin(LOCAL);
    store.recordKnock(REQUESTER, "alice", "first attempt", "knock-1");
    store.recordKnock(REQUESTER, "alice-new", "retry", "knock-2");
    store.recordKnock(SECOND_REQUESTER, "bob", "another request", "knock-3");

    const state = {
      invites: [],
      shares: [],
      deletions: [],
      accessRequests: [],
      canvasInvitesFrom: "everyone",
    };
    const doc = {
      current: state,
      change(change: (draft: typeof state) => void) {
        change(state);
      },
      on: () => () => {},
    };
    const controller = messagezWidget.create({
      doc,
      width: 560,
      height: 500,
      keyboard: {},
      widgetId: "messagez",
      canvasElement: {},
      canvasStore: store,
    } as any) as ReturnType<typeof messagezWidget.create> & { testHooks: MessagezTestHooks };

    await Promise.resolve();
    expect(Object.keys(store.doc().pendingKnocks ?? {})).toEqual([REQUESTER, SECOND_REQUESTER]);
    expect(store.doc().pendingKnocks?.[REQUESTER]).toMatchObject({
      knockId: "knock-1",
      requesterUsername: "alice",
      message: "first attempt",
      decisions: [],
    });

    const ignorePosition = controller.testHooks.getKnockActionGlobalPos(REQUESTER, "ignore");
    expect(ignorePosition).not.toBeNull();
    const ignoreButton = findContainerAt(controller.container, ignorePosition!);
    expect(ignoreButton).toBeDefined();
    ignoreButton!.listeners("pointertap")[0]({ stopPropagation: vi.fn() } as any);
    expect(store.doc().pendingKnocks?.[REQUESTER]?.decisions).toEqual([]);
    expect(controller.testHooks.getVisibleKnockRequesterIds()).not.toContain(REQUESTER);

    const sendDecline = vi.fn(async () => {});
    initBridge({ sendCanvasKnockDecline: sendDecline } as any);
    const rejectPosition = controller.testHooks.getKnockActionGlobalPos(SECOND_REQUESTER, "reject");
    expect(rejectPosition).not.toBeNull();
    const rejectButton = findContainerAt(controller.container, rejectPosition!);
    expect(rejectButton).toBeDefined();
    rejectButton!.listeners("pointertap")[0]({ stopPropagation: vi.fn() } as any);
    await Promise.resolve();
    await Promise.resolve();

    const rejected = store.doc().pendingKnocks?.[SECOND_REQUESTER];
    expect(rejected?.decisions).toHaveLength(1);
    expect(rejected?.decisions[0]).toMatchObject({ decision: "decline", byNodeId: LOCAL });
    expect(sendDecline).toHaveBeenCalledOnce();
    expect(store.resolveKnockDecision(rejected!)).toMatchObject({ outcome: "declined" });

    store.addKnockDecision(SECOND_REQUESTER, REQUESTER, "approve", "viewer");
    expect(store.resolveKnockDecision(store.doc().pendingKnocks![SECOND_REQUESTER])).toMatchObject({
      outcome: "declined",
      decidedBy: LOCAL,
    });
    controller.destroy();
  });
});

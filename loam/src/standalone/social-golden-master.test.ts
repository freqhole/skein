import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Repo } from "@automerge/automerge-repo";
import { CanvasStore } from "../canvas/canvas-store";
import type { FriendzProtocol } from "../p2p/friends-protocol";
import {
  destroyBridge,
  gossipFriendRequestsNow,
  initKnockSocialDocBridge,
  setGossipNowHook,
} from "../p2p/friendz-bridge";
import {
  applyIncomingFriendRequest,
  applyRelayedOutboundRequestUpdate,
  approveKnock,
  declineKnock,
  initFriendzWiring,
  mergeGossipDigestKnocks,
  mergeGossipDigestProfiles,
  pruneExpiredFriendRequestRelay,
} from "./friendz-wiring";
import type { SocialDoc } from "../../widgets/narthex/social/types";
import { createTestRepo } from "../test-helpers/automerge-helpers";
import {
  GoldenMasterRecorder,
  goldenDirectory,
  plainJson,
  readGoldenMasters,
  stableJson,
  writeGoldenMasters,
  type GoldenMaster,
} from "../test-helpers/golden-master";

vi.mock("../p2p/identity", () => ({
  getStoredIdentity: vi.fn(async () => ({ node_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })),
  getMiddenNode: vi.fn(async () => ({
    node_id: () => "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    open_bi: async (peer: string, alpn: string) => ({
      peer_node_id: () => peer,
      alpn: () => alpn,
      write_message: async () => {},
      read_message: async () => null,
      close: () => {},
    }),
    accept: async () => null,
  })),
}));

const LOCAL = "a".repeat(64);
const RELAY = "b".repeat(64);
const REQUESTER = "c".repeat(64);
const TARGET = "d".repeat(64);
const OTHER = "e".repeat(64);
const TEST_NOW = "2026-01-02T03:04:05.000Z";
const EXPIRY = "2026-03-03T03:04:05.000Z";
const goldenMode = process.env.SOCIAL_GOLDEN_RECORD === "1";
const recorder = new GoldenMasterRecorder();
const goldenPath = goldenDirectory(import.meta.url);

const baseState = {
  profile: {
    username: "local",
    bio: "local bio",
    avatarDataUrl: "",
    accentColor: 0x123456,
    nodeId: LOCAL,
  },
  friends: [] as any[],
  groups: [] as any[],
  shareGroups: [] as any[],
  pendingRequests: [] as any[],
  outboundRequests: [] as any[],
  profileVisibility: "friends",
  friendRequestsFrom: "everyone",
};

function createSocialDoc(seed: Record<string, unknown> = {}): {
  repo: Repo;
  socialDoc: SocialDoc;
} {
  const repo = createTestRepo();
  const state = { ...plainJson(baseState), ...plainJson(seed) };
  const socialDoc = {
    get current() {
      return state;
    },
    change(change: (draft: any) => void) {
      change(state);
    },
    on: () => () => {},
  } as SocialDoc;
  return { repo, socialDoc };
}

function friend(nodeId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `friend-${nodeId.slice(0, 4)}`,
    alias: "",
    username: "peer",
    group: "default",
    nodeIds: [
      {
        nodeId,
        addedAt: TEST_NOW,
        lastSeenAt: TEST_NOW,
        username: "peer",
        bio: "",
        avatarDataUrl: "",
      },
    ],
    createdAt: TEST_NOW,
    isHub: false,
    ...overrides,
  };
}

async function capture(
  filename: string,
  fn: string,
  socialDoc: SocialDoc,
  event: unknown,
  messagesOut: unknown[],
  invoke: () => void | Promise<void>
): Promise<GoldenMaster> {
  const record = await recorder.wrap(
    filename,
    fn,
    socialDoc,
    event,
    new Date().toISOString(),
    messagesOut,
    invoke
  );
  if (!goldenMode) {
    const fixture = (await readGoldenMasters(goldenPath)).find((file) => file.filename === filename);
    expect(fixture?.record).toEqual(record);
  }
  return record;
}

interface WiringHarness {
  protocol: FriendzProtocol;
  onlinePeers: (peers: string[]) => void;
  sent: unknown[];
  stop: () => void;
}

async function createWiringHarness(socialDoc: SocialDoc): Promise<WiringHarness> {
  const repo = createTestRepo();
  const store = CanvasStore.create(repo);
  const adapter = {
    registerAlpnHandler: vi.fn(),
    onPeerConnect: vi.fn(() => () => {}),
    onConnectionStateChange: vi.fn(() => () => {}),
    addPeer: vi.fn(async () => {}),
    forgetPeer: vi.fn(),
  };
  const result = await initFriendzWiring({
    repo,
    irohAdapter: adapter as any,
    store,
    narthexDocId: store.handle.documentId,
    socialWidgetId: "social",
    messagezWidgetId: "messagez",
    socialDoc,
  });
  if (!result) throw new Error("friendz wiring did not initialize");

  const sent: unknown[] = [];
  vi.spyOn(result.protocol, "sendGossipDigest").mockImplementation(async (peerNodeId, payload) => {
    sent.push({ peerNodeId, payload: plainJson(payload) });
  });
  const onlinePeers = vi.spyOn(result.protocol, "getOnlinePeers");

  return {
    protocol: result.protocol,
    onlinePeers(peers) {
      onlinePeers.mockReturnValue(peers);
    },
    sent,
    stop() {
      result.unsubs.forEach((unsubscribe) => unsubscribe());
      destroyBridge();
      setGossipNowHook(null);
    },
  };
}

function protocolWithMessages(messagesOut: unknown[]) {
  return {
    sendFriendAccept: vi.fn(async (peerNodeId: string) => {
      messagesOut.push({ type: "friend-accept", peerNodeId });
    }),
    requestProfile: vi.fn(async (peerNodeId: string) => {
      messagesOut.push({ type: "profile-request", peerNodeId });
    }),
  } as unknown as FriendzProtocol;
}

function fakeKnockStore(event: any, messagesOut: unknown[]) {
  const store = {
    handle: { documentId: event.canvasDocId },
    doc: () => ({
      pendingKnocks: {
        [event.requesterNodeId]: {
          requesterNodeId: event.requesterNodeId,
          requesterUsername: event.requesterUsername ?? "requester",
          message: "please let me in",
          knockId: "knock-1",
          knockedAt: TEST_NOW,
          decisions: [],
        },
      },
    }),
    isAdmin: () => true,
    setRole: (nodeId: string, role: string) => {
      messagesOut.push({ type: "set-role", nodeId, role });
    },
    addKnockDecision: (
      nodeId: string,
      byNodeId: string,
      decision: string,
      role?: string
    ) => {
      messagesOut.push({
        type: "add-knock-decision",
        nodeId,
        byNodeId,
        decision,
        ...(role ? { role } : {}),
      });
    },
    getRole: (_nodeId: string) => event.role,
  };
  return store as unknown as CanvasStore;
}

function setupKnockRelay(socialDoc: SocialDoc, fromNodeId: string, messagesOut: unknown[]) {
  const relaySocial = createSocialDoc({
    ...socialDoc.current,
    friends: [...(socialDoc.current.friends ?? []), friend(fromNodeId)],
  }).socialDoc;
  initKnockSocialDocBridge(relaySocial);
  const store = CanvasStore.create(createTestRepo());
  store.setRole(fromNodeId, "member");
  const recordKnock = store.recordKnock.bind(store);
  vi.spyOn(store, "recordKnock").mockImplementation((...args) => {
    messagesOut.push({ type: "record-knock", args });
    return recordKnock(...args);
  });
  const open = vi.spyOn(CanvasStore, "open").mockResolvedValue(store);
  return () => {
    open.mockRestore();
    initKnockSocialDocBridge(null);
  };
}

async function replay(record: GoldenMaster): Promise<GoldenMaster> {
  vi.setSystemTime(new Date(record.nowIso));
  const state = createSocialDoc(record.stateIn as Record<string, unknown>);
  const event = record.event as any;
  const messagesOut: unknown[] = [];
  let invoke: () => void | Promise<void>;
  let stop: (() => void) | undefined;

  switch (record.fn) {
    case "applyIncomingFriendRequest": {
      const protocol = protocolWithMessages(messagesOut);
      invoke = () =>
        applyIncomingFriendRequest(
          { protocol, sDoc: state.socialDoc },
          event.fromNodeId,
          event.msg,
          event.relayedBy
        );
      break;
    }
    case "applyRelayedOutboundRequestUpdate":
      invoke = () =>
        applyRelayedOutboundRequestUpdate(state.socialDoc, event.toNodeId, event.info);
      break;
    case "pruneExpiredFriendRequestRelay":
      invoke = () => pruneExpiredFriendRequestRelay(state.socialDoc);
      break;
    case "computeAndSendGossipDigest": {
      const wiring = await createWiringHarness(state.socialDoc);
      stop = wiring.stop;
      wiring.onlinePeers([event.peerNodeId]);
      invoke = async () => {
        gossipFriendRequestsNow();
        await Promise.resolve();
        messagesOut.push(...wiring.sent.splice(0));
      };
      break;
    }
    case "onGossipDigest": {
      const wiring = await createWiringHarness(state.socialDoc);
      stop = wiring.stop;
      wiring.onlinePeers(event.onlinePeers ?? []);
      invoke = async () => {
        wiring.protocol.onGossipDigest?.(event.message, event.fromNodeId);
        await Promise.resolve();
        if (event.gossipNow) {
          gossipFriendRequestsNow();
          await Promise.resolve();
        }
        messagesOut.push(...wiring.sent.splice(0));
      };
      break;
    }
    case "mergeGossipDigestKnocks": {
      stop = setupKnockRelay(state.socialDoc, event.fromNodeId, messagesOut);
      invoke = async () => {
        await mergeGossipDigestKnocks(
          {} as Repo,
          event.message,
          event.fromNodeId,
          (info) => messagesOut.push({ type: "knock-relayed", info })
        );
      };
      break;
    }
    case "mergeGossipDigestProfiles":
      invoke = async () => {
        await mergeGossipDigestProfiles(
          { find: async (docId: string) => messagesOut.push({ type: "profile-sync", docId }) } as any,
          state.socialDoc,
          event.message,
          event.fromNodeId,
          (info) => messagesOut.push({ type: "profile-relayed", info })
        );
      };
      break;
    case "approveKnock": {
      const store = fakeKnockStore(event, messagesOut);
      const protocol = {
        sendFriendAccept: async (peerNodeId: string) =>
          messagesOut.push({ type: "friend-accept", peerNodeId }),
        sendCanvasKnockApprove: async (peerNodeId: string, payload: unknown) =>
          messagesOut.push({ type: "canvas-knock-approve", peerNodeId, payload }),
      } as unknown as FriendzProtocol;
      invoke = () =>
        approveKnock(
          { protocol, store, socialDoc: state.socialDoc, localNodeId: event.localNodeId },
          event.requesterNodeId,
          event.role
        );
      break;
    }
    case "declineKnock": {
      const store = fakeKnockStore(event, messagesOut);
      const protocol = {
        sendCanvasKnockDecline: async (peerNodeId: string, payload: unknown) =>
          messagesOut.push({ type: "canvas-knock-decline", peerNodeId, payload }),
      } as unknown as FriendzProtocol;
      invoke = () =>
        declineKnock(
          { protocol, store, localNodeId: event.localNodeId },
          event.requesterNodeId
        );
      break;
    }
    default:
      throw new Error(`unknown golden-master function: ${record.fn}`);
  }

  try {
    const result = await recorder.wrap(
      `${record.fn}-replay.json`,
      record.fn,
      state.socialDoc,
      event,
      record.nowIso,
      messagesOut,
      invoke
    );
    return result;
  } finally {
    stop?.();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(TEST_NOW));
  vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("fixed-id");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  destroyBridge();
  setGossipNowHook(null);
});

afterAll(async () => {
  if (goldenMode) await writeGoldenMasters(goldenPath, recorder.filesToWrite);
});

describe("social golden masters", () => {
  it("dedupes incoming requests by sender and refreshes identity in place", async () => {
    const { socialDoc } = createSocialDoc();
    const messagesOut: unknown[] = [];
    const protocol = protocolWithMessages(messagesOut);
    const first = {
      fromNodeId: REQUESTER,
      msg: { fromUsername: "alice", bio: "old bio", avatarDataUrl: "data:old" },
      relayedBy: "",
    };

    await capture(
      "applyIncomingFriendRequest-resend-original.json",
      "applyIncomingFriendRequest",
      socialDoc,
      first,
      messagesOut,
      () => applyIncomingFriendRequest({ protocol, sDoc: socialDoc }, first.fromNodeId, first.msg)
    );

    messagesOut.length = 0;
    const resend = {
      fromNodeId: REQUESTER,
      msg: {
        fromUsername: "alice-new",
        bio: "new bio",
        avatarDataUrl: "data:new",
        accentColor: 0x654321,
      },
      relayedBy: "",
    };
    const record = await capture(
      "applyIncomingFriendRequest-resend-refresh.json",
      "applyIncomingFriendRequest",
      socialDoc,
      resend,
      messagesOut,
      () => applyIncomingFriendRequest({ protocol, sDoc: socialDoc }, resend.fromNodeId, resend.msg)
    );

    expect(record.stateOut).toMatchObject({
      pendingRequests: [
        {
          fromNodeId: REQUESTER,
          fromUsername: "alice-new",
          fromBio: "new bio",
          fromAvatarDataUrl: "data:new",
          fromAccentColor: 0x654321,
          status: "pending",
        },
      ],
    });
    expect((record.stateOut as any).pendingRequests).toHaveLength(1);
  });

  it("auto-accepts a reciprocal request and mirrors the outbound status", async () => {
    const { socialDoc } = createSocialDoc({
      outboundRequests: [
        { toNodeId: REQUESTER, toUsername: "alice", sentAt: TEST_NOW, status: "pending" },
      ],
    });
    const messagesOut: unknown[] = [];
    const protocol = protocolWithMessages(messagesOut);
    const event = {
      fromNodeId: REQUESTER,
      msg: { fromUsername: "alice" },
      relayedBy: "",
    };
    const record = await capture(
      "applyIncomingFriendRequest-reciprocal-accept.json",
      "applyIncomingFriendRequest",
      socialDoc,
      event,
      messagesOut,
      () => applyIncomingFriendRequest({ protocol, sDoc: socialDoc }, event.fromNodeId, event.msg)
    );

    expect((record.stateOut as any).outboundRequests[0].status).toBe("accepted");
    expect((record.stateOut as any).pendingRequests[0].status).toBe("accepted");
    expect((record.stateOut as any).friends[0].nodeIds[0].nodeId).toBe(REQUESTER);
    expect(record.messagesOut).toContainEqual({ type: "friend-accept", peerNodeId: REQUESTER });
  });

  it("keeps a previously set hub flag when a later request omits it", async () => {
    const { socialDoc } = createSocialDoc({ friends: [friend(REQUESTER, { isHub: true })] });
    const messagesOut: unknown[] = [];
    const protocol = protocolWithMessages(messagesOut);
    const event = {
      fromNodeId: REQUESTER,
      msg: { fromUsername: "alice" },
      relayedBy: "",
    };
    const record = await capture(
      "applyIncomingFriendRequest-sticky-hub.json",
      "applyIncomingFriendRequest",
      socialDoc,
      event,
      messagesOut,
      () => applyIncomingFriendRequest({ protocol, sDoc: socialDoc }, event.fromNodeId, event.msg)
    );

    expect((record.stateOut as any).friends[0].isHub).toBe(true);
  });

  it("folds relayed target identity into the outbound request and friend entry", async () => {
    const { socialDoc } = createSocialDoc({
      outboundRequests: [
        { toNodeId: TARGET, toUsername: "", sentAt: TEST_NOW, status: "pending" },
      ],
      friends: [friend(TARGET, { username: "" })],
    });
    const event = {
      toNodeId: TARGET,
      info: {
        toUsername: "carol",
        toBio: "hello",
        toAvatarDataUrl: "data:carol",
        toAccentColor: 0xabcdef,
      },
    };
    const record = await capture(
      "applyRelayedOutboundRequestUpdate-identity.json",
      "applyRelayedOutboundRequestUpdate",
      socialDoc,
      event,
      [],
      () => applyRelayedOutboundRequestUpdate(socialDoc, event.toNodeId, event.info)
    );

    expect((record.stateOut as any).outboundRequests[0]).toMatchObject({
      toUsername: "carol",
      toBio: "hello",
      toAvatarDataUrl: "data:carol",
      toAccentColor: 0xabcdef,
    });
    expect((record.stateOut as any).friends[0].nodeIds[0].username).toBe("carol");
  });

  it("expires outbound requests and drops expired relay and outcome entries", async () => {
    const { socialDoc } = createSocialDoc({
      outboundRequests: [
        { toNodeId: REQUESTER, status: "pending", expiresAt: "2026-01-01T00:00:00.000Z" },
        { toNodeId: TARGET, status: "accepted", expiresAt: "2026-01-01T00:00:00.000Z" },
      ],
      relayedFriendRequests: [
        { fromNodeId: REQUESTER, toNodeId: TARGET, expiresAt: "2026-01-01T00:00:00.000Z" },
        { fromNodeId: OTHER, toNodeId: TARGET, expiresAt: EXPIRY },
      ],
      relayedFriendRequestOutcomes: [
        { fromNodeId: REQUESTER, resolverNodeId: TARGET, expiresAt: "2026-01-01T00:00:00.000Z" },
      ],
    });
    const record = await capture(
      "pruneExpiredFriendRequestRelay-expired.json",
      "pruneExpiredFriendRequestRelay",
      socialDoc,
      {},
      [],
      () => pruneExpiredFriendRequestRelay(socialDoc)
    );

    expect((record.stateOut as any).outboundRequests.map((request: any) => request.status)).toEqual([
      "expired",
      "accepted",
    ]);
    expect((record.stateOut as any).relayedFriendRequests).toHaveLength(1);
    expect((record.stateOut as any).relayedFriendRequestOutcomes).toEqual([]);
  });

  it("relays a request with its original absolute deadline to each online friend, then stops at expiry", async () => {
    const initialRequest = {
      fromNodeId: REQUESTER,
      fromUsername: "alice",
      fromBio: "requester bio",
      fromAvatarDataUrl: "",
      toNodeId: TARGET,
      requestedAt: TEST_NOW,
      expiresAt: EXPIRY,
    };
    const { socialDoc } = createSocialDoc({
      friends: [friend(RELAY), friend(OTHER)],
      relayedFriendRequests: [initialRequest],
    });
    const wiring = await createWiringHarness(socialDoc);

    try {
      for (const [peerNodeId, filename] of [
        [RELAY, "computeAndSendGossipDigest-relay-active-first-peer.json"],
        [OTHER, "computeAndSendGossipDigest-relay-active-second-peer.json"],
      ]) {
        wiring.sent.length = 0;
        wiring.onlinePeers([peerNodeId]);
        const record = await capture(
          filename,
          "computeAndSendGossipDigest",
          socialDoc,
          { peerNodeId },
          wiring.sent,
          async () => {
            gossipFriendRequestsNow();
            await Promise.resolve();
          }
        );
        expect((record.messagesOut[0] as any).payload.pendingFriendRequests[0].expiresAt).toBe(
          EXPIRY
        );
      }

      vi.setSystemTime(new Date(new Date(EXPIRY).getTime() + 1));
      wiring.sent.length = 0;
      wiring.onlinePeers([RELAY]);
      const expired = await capture(
        "computeAndSendGossipDigest-relay-expired.json",
        "computeAndSendGossipDigest",
        socialDoc,
        { peerNodeId: RELAY },
        wiring.sent,
        async () => {
          gossipFriendRequestsNow();
          await Promise.resolve();
        }
      );
      expect(expired.messagesOut).toEqual([]);
      expect((expired.stateOut as any).relayedFriendRequests).toEqual([]);
    } finally {
      wiring.stop();
    }
  });

  it("keeps the original deadline when a digest relays a request through another hop", async () => {
    const { socialDoc } = createSocialDoc({ friends: [friend(RELAY)] });
    const wiring = await createWiringHarness(socialDoc);
    const event = {
      fromNodeId: RELAY,
      onlinePeers: [RELAY],
      message: {
        canvasUpdates: [],
        pendingInvites: [],
        pendingKnocks: [],
        pendingFriendRequests: [initialRelayRequest()],
      },
    };

    try {
      const record = await capture(
        "onGossipDigest-relay-request.json",
        "onGossipDigest",
        socialDoc,
        event,
        wiring.sent,
        async () => {
          wiring.protocol.onGossipDigest?.(event.message as any, event.fromNodeId);
          await Promise.resolve();
        }
      );
      expect((record.stateOut as any).relayedFriendRequests[0].expiresAt).toBe(EXPIRY);
      expect((record.messagesOut[0] as any).payload.pendingFriendRequests[0].expiresAt).toBe(EXPIRY);
    } finally {
      wiring.stop();
    }
  });

  it("keeps the original deadline through two relay holders to the target", async () => {
    const original = initialRelayRequest();
    expect(original.expiresAt).toBe(EXPIRY);
    const holder1 = createSocialDoc({ friends: [friend(REQUESTER), friend(OTHER)] });
    const wiring1 = await createWiringHarness(holder1.socialDoc);
    let forwarded: any;
    try {
      wiring1.onlinePeers([OTHER]);
      wiring1.protocol.onGossipDigest?.({
        canvasUpdates: [],
        pendingInvites: [],
        pendingKnocks: [],
        pendingFriendRequests: [original],
      } as any, REQUESTER);
      await Promise.resolve();
      gossipFriendRequestsNow();
      await Promise.resolve();

      expect((holder1.socialDoc.current as any).relayedFriendRequests[0].expiresAt).toBe(EXPIRY);
      const toOther = (wiring1.sent as any[]).filter((message) => message.peerNodeId === OTHER);
      expect(toOther).toHaveLength(1);
      expect(toOther[0].payload.pendingFriendRequests[0].expiresAt).toBe(EXPIRY);
      forwarded = toOther[0].payload;
    } finally {
      wiring1.stop();
    }

    const holder2 = createSocialDoc({ friends: [friend(RELAY), friend(TARGET)] });
    const wiring2 = await createWiringHarness(holder2.socialDoc);
    const event = {
      fromNodeId: RELAY,
      onlinePeers: [TARGET],
      gossipNow: true,
      message: forwarded,
    };
    let delivered: any;
    try {
      const record = await capture(
        "onGossipDigest-two-holder-relay.json",
        "onGossipDigest",
        holder2.socialDoc,
        event,
        wiring2.sent,
        async () => {
          wiring2.onlinePeers(event.onlinePeers);
          wiring2.protocol.onGossipDigest?.(event.message, event.fromNodeId);
          await Promise.resolve();
          gossipFriendRequestsNow();
          await Promise.resolve();
        }
      );
      expect((record.stateOut as any).relayedFriendRequests[0].expiresAt).toBe(EXPIRY);
      const toTarget = (record.messagesOut as any[]).filter((message) => message.peerNodeId === TARGET);
      expect(toTarget).toHaveLength(1);
      delivered = toTarget[0].payload.pendingFriendRequests[0];
      expect(delivered.expiresAt).toBe(EXPIRY);
    } finally {
      wiring2.stop();
    }

    const target = createSocialDoc();
    applyIncomingFriendRequest(
      { protocol: protocolWithMessages([]), sDoc: target.socialDoc },
      delivered.fromNodeId,
      {
        fromUsername: delivered.fromUsername,
        bio: delivered.fromBio,
        avatarDataUrl: delivered.fromAvatarDataUrl,
        expiresAt: delivered.expiresAt,
      },
      OTHER
    );
    expect(target.socialDoc.current.pendingRequests).toHaveLength(1);
    expect(target.socialDoc.current.pendingRequests[0]).toMatchObject({
      fromNodeId: REQUESTER,
      status: "pending",
      relayedBy: OTHER,
      expiresAt: EXPIRY,
    });
  });

  it("preserves a shorter deadline through two relay holders to the target", async () => {
    const expiresAt = "2026-01-12T03:04:05.000Z";
    const original = { ...initialRelayRequest(), expiresAt };
    const holder1 = createSocialDoc({ friends: [friend(REQUESTER), friend(OTHER)] });
    const wiring1 = await createWiringHarness(holder1.socialDoc);
    let forwarded: any;
    try {
      wiring1.onlinePeers([OTHER]);
      wiring1.protocol.onGossipDigest?.({
        canvasUpdates: [],
        pendingInvites: [],
        pendingKnocks: [],
        pendingFriendRequests: [original],
      } as any, REQUESTER);
      await Promise.resolve();
      gossipFriendRequestsNow();
      await Promise.resolve();

      expect((holder1.socialDoc.current as any).relayedFriendRequests[0].expiresAt).toBe(expiresAt);
      const toOther = (wiring1.sent as any[]).filter((message) => message.peerNodeId === OTHER);
      expect(toOther).toHaveLength(1);
      expect(toOther[0].payload.pendingFriendRequests[0].expiresAt).toBe(expiresAt);
      forwarded = toOther[0].payload;
    } finally {
      wiring1.stop();
    }

    const holder2 = createSocialDoc({ friends: [friend(RELAY), friend(TARGET)] });
    const wiring2 = await createWiringHarness(holder2.socialDoc);
    let delivered: any;
    try {
      wiring2.onlinePeers([TARGET]);
      wiring2.protocol.onGossipDigest?.(forwarded, RELAY);
      await Promise.resolve();
      gossipFriendRequestsNow();
      await Promise.resolve();

      expect((holder2.socialDoc.current as any).relayedFriendRequests[0].expiresAt).toBe(expiresAt);
      const toTarget = (wiring2.sent as any[]).filter((message) => message.peerNodeId === TARGET);
      expect(toTarget).toHaveLength(1);
      delivered = toTarget[0].payload.pendingFriendRequests[0];
      expect(delivered.expiresAt).toBe(expiresAt);
    } finally {
      wiring2.stop();
    }

    const target = createSocialDoc();
    applyIncomingFriendRequest(
      { protocol: protocolWithMessages([]), sDoc: target.socialDoc },
      delivered.fromNodeId,
      {
        fromUsername: delivered.fromUsername,
        bio: delivered.fromBio,
        avatarDataUrl: delivered.fromAvatarDataUrl,
        expiresAt: delivered.expiresAt,
      },
      OTHER
    );
    expect(target.socialDoc.current.pendingRequests).toHaveLength(1);
    expect(target.socialDoc.current.pendingRequests[0]).toMatchObject({
      fromNodeId: REQUESTER,
      status: "pending",
      relayedBy: OTHER,
      expiresAt,
    });
  });

  it("folds an outcome relayed back to the requester into its outbound request", async () => {
    const { socialDoc } = createSocialDoc({
      outboundRequests: [
        { toNodeId: TARGET, toUsername: "", sentAt: TEST_NOW, status: "pending" },
      ],
      friends: [friend(RELAY)],
    });
    const wiring = await createWiringHarness(socialDoc);
    const event = {
      fromNodeId: RELAY,
      onlinePeers: [RELAY],
      message: {
        canvasUpdates: [],
        pendingInvites: [],
        pendingKnocks: [],
        friendRequestOutcomes: [
          {
            fromNodeId: LOCAL,
            resolverNodeId: TARGET,
            outcome: "accepted",
            resolverUsername: "carol",
            resolverBio: "hello",
            resolverAvatarDataUrl: "data:carol",
            resolverAccentColor: 0xabcdef,
            resolvedAt: TEST_NOW,
            expiresAt: EXPIRY,
          },
        ],
      },
    };

    try {
      const record = await capture(
        "onGossipDigest-outcome-folded.json",
        "onGossipDigest",
        socialDoc,
        event,
        wiring.sent,
        async () => {
          wiring.protocol.onGossipDigest?.(event.message as any, event.fromNodeId);
          await Promise.resolve();
        }
      );
      expect((record.stateOut as any).outboundRequests[0]).toMatchObject({
        toNodeId: TARGET,
        toUsername: "carol",
        toBio: "hello",
        status: "accepted",
      });
      expect((record.stateOut as any).friends.some((entry: any) =>
        entry.nodeIds.some((node: any) => node.nodeId === TARGET)
      )).toBe(true);
    } finally {
      wiring.stop();
    }
  });

  it("merges relayed knocks and profile pointers", async () => {
    const { repo, socialDoc } = createSocialDoc({ friends: [friend(TARGET)] });
    const knockMessages: unknown[] = [];
    const stopKnockRelay = setupKnockRelay(socialDoc, RELAY, knockMessages);
    const knockEvent = {
      fromNodeId: RELAY,
      message: {
        pendingKnocks: [
          {
            knockId: "knock-1",
            canvasDocId: "canvas-1",
            requesterNodeId: REQUESTER,
            requesterUsername: "alice",
            message: "please let me in",
            knockedAt: TEST_NOW,
          },
        ],
      },
    };
    let knockRecord: GoldenMaster;
    try {
      knockRecord = await capture(
        "mergeGossipDigestKnocks-relayed.json",
        "mergeGossipDigestKnocks",
        socialDoc,
        knockEvent,
        knockMessages,
        async () =>
          mergeGossipDigestKnocks(
            repo,
            knockEvent.message,
            knockEvent.fromNodeId,
            (info) => knockMessages.push({ type: "knock-relayed", info })
          )
      );
    } finally {
      stopKnockRelay();
    }
    expect(knockRecord.messagesOut).toContainEqual({
      type: "knock-relayed",
      info: { canvasDocId: "canvas-1", requesterNodeId: REQUESTER, relayedBy: RELAY },
    });

    const profileMessages: unknown[] = [];
    const profileEvent = {
      fromNodeId: RELAY,
      message: {
        profiles: [{ peerNodeId: TARGET, profileDocId: "profile-1", updatedAt: TEST_NOW }],
      },
    };
    const profileRecord = await capture(
      "mergeGossipDigestProfiles-relayed.json",
      "mergeGossipDigestProfiles",
      socialDoc,
      profileEvent,
      profileMessages,
      async () =>
        mergeGossipDigestProfiles(
          { find: async (docId: string) => profileMessages.push({ type: "profile-sync", docId }) } as any,
          socialDoc,
          profileEvent.message,
          profileEvent.fromNodeId,
          (info) => profileMessages.push({ type: "profile-relayed", info })
        )
    );
    expect((profileRecord.stateOut as any).friends[0].nodeIds[0]).toMatchObject({
      profileDocId: "profile-1",
      profileUpdatedAt: TEST_NOW,
    });
  });

  it("records knock approval and rejection effects", async () => {
    const approvalState = createSocialDoc();
    const approveMessages: unknown[] = [];
    const approveEvent = {
      canvasDocId: "canvas-1",
      localNodeId: LOCAL,
      requesterNodeId: REQUESTER,
      requesterUsername: "alice",
      role: "member",
    };
    const approveStore = fakeKnockStore(approveEvent, approveMessages);
    const approveProtocol = {
      sendFriendAccept: async (peerNodeId: string) =>
        approveMessages.push({ type: "friend-accept", peerNodeId }),
      sendCanvasKnockApprove: async (peerNodeId: string, payload: unknown) =>
        approveMessages.push({ type: "canvas-knock-approve", peerNodeId, payload }),
    } as unknown as FriendzProtocol;
    const approved = await capture(
      "approveKnock-approved.json",
      "approveKnock",
      approvalState.socialDoc,
      approveEvent,
      approveMessages,
      () =>
        approveKnock(
          {
            protocol: approveProtocol,
            store: approveStore,
            socialDoc: approvalState.socialDoc,
            localNodeId: LOCAL,
          },
          REQUESTER,
          "member"
        )
    );
    expect(approved.messagesOut).toContainEqual({
      type: "add-knock-decision",
      nodeId: REQUESTER,
      byNodeId: LOCAL,
      decision: "approve",
      role: "member",
    });
    expect((approved.stateOut as any).friends[0].nodeIds[0].nodeId).toBe(REQUESTER);

    const declineState = createSocialDoc();
    const declineMessages: unknown[] = [];
    const declineEvent = { ...approveEvent, requesterNodeId: OTHER };
    const declineStore = fakeKnockStore(declineEvent, declineMessages);
    const declineProtocol = {
      sendCanvasKnockDecline: async (peerNodeId: string, payload: unknown) =>
        declineMessages.push({ type: "canvas-knock-decline", peerNodeId, payload }),
    } as unknown as FriendzProtocol;
    const declined = await capture(
      "declineKnock-rejected.json",
      "declineKnock",
      declineState.socialDoc,
      declineEvent,
      declineMessages,
      () =>
        declineKnock(
          { protocol: declineProtocol, store: declineStore, localNodeId: LOCAL },
          OTHER
        )
    );
    expect(declined.messagesOut).toContainEqual({
      type: "add-knock-decision",
      nodeId: OTHER,
      byNodeId: LOCAL,
      decision: "decline",
    });
  });

  it("keeps one knock per requester and resolves by the first decision", () => {
    const repo = createTestRepo();
    const store = CanvasStore.create(repo);
    store.recordKnock(REQUESTER, "alice", "first attempt", "knock-1");
    store.recordKnock(REQUESTER, "alice-new", "retry", "knock-2");

    const pending = store.doc().pendingKnocks?.[REQUESTER];
    expect(Object.keys(store.doc().pendingKnocks ?? {})).toEqual([REQUESTER]);
    expect(pending).toMatchObject({
      knockId: "knock-1",
      requesterUsername: "alice",
      message: "first attempt",
      decisions: [],
    });

    store.addKnockDecision(REQUESTER, LOCAL, "approve", "viewer");
    store.addKnockDecision(REQUESTER, OTHER, "decline");
    expect(store.resolveKnockDecision(store.doc().pendingKnocks![REQUESTER])).toEqual({
      outcome: "approved",
      decidedBy: LOCAL,
      role: "viewer",
    });
  });

  it("replays every recording against current behavior", async () => {
    if (goldenMode) return;
    const fixtures = await readGoldenMasters(goldenPath);
    expect(fixtures.length).toBeGreaterThan(0);
    const duplicateKeys = new Set<string>();

    for (const fixture of fixtures) {
      const key = stableJson(fixture.record);
      expect(duplicateKeys.has(key), fixture.filename).toBe(false);
      duplicateKeys.add(key);
      expect(await replay(fixture.record), fixture.filename).toEqual(fixture.record);
    }
  });

});

function initialRelayRequest() {
  return {
    fromNodeId: REQUESTER,
    fromUsername: "alice",
    fromBio: "requester bio",
    fromAvatarDataUrl: "",
    toNodeId: TARGET,
    requestedAt: TEST_NOW,
    expiresAt: EXPIRY,
  };
}

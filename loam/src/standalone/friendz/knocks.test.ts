import { afterEach, describe, expect, it, vi } from "vitest";
import { getConflicts, ImmutableString } from "@automerge/automerge";
import { log } from "@freqhole/reliquary/utils";
import { CanvasStore } from "../../canvas/canvas-store";
import { destroyBridge, initKnockSocialDocBridge } from "../../p2p/friendz-bridge";
import { createTestRepo } from "../../test-helpers/automerge-helpers";
import type { SocialDoc } from "../../../widgets/narthex/social/types";
import { mergeGossipDigestKnocks } from "./knocks";

const relay = "relay";
const requester = "requester";

function setFriends(...nodeIds: string[]): void {
  initKnockSocialDocBridge({
    current: { friends: nodeIds.map((nodeId) => ({ nodeIds: [{ nodeId }] })) },
    on: () => () => {},
  } as SocialDoc);
}

function knock(canvasDocId: string, requesterNodeId = requester) {
  return {
    knockId: "knock-id",
    canvasDocId,
    requesterNodeId,
    requesterUsername: "requester",
    message: "please",
    knockedAt: "2026-01-01T00:00:00Z",
    relayedBy: "forged",
  };
}

afterEach(() => {
  destroyBridge();
  vi.restoreAllMocks();
});

describe("mergeGossipDigestKnocks", () => {
  it("uses the immediate friend's explicit role on each referenced canvas", async () => {
    const repo = createTestRepo();
    const member = CanvasStore.create(repo);
    const admin = CanvasStore.create(repo);
    const viewer = CanvasStore.create(repo);
    const absent = CanvasStore.create(repo);
    const malformed = CanvasStore.create(repo);
    member.setRole(relay, "member");
    admin.setRole(relay, "admin");
    viewer.setRole(relay, "viewer");
    malformed.handle.change((doc) => {
      doc.acl = {};
      Reflect.set(doc.acl, relay, { role: ["member"] });
    });
    setFriends(relay);
    const onRelayed = vi.fn();

    await mergeGossipDigestKnocks(repo, {
      pendingKnocks: [member, viewer, absent, malformed, admin].map((store) =>
        knock(store.handle.documentId)
      ),
    }, relay, onRelayed);

    expect(member.doc().pendingKnocks?.[requester]).toMatchObject({ requesterNodeId: requester });
    expect(admin.doc().pendingKnocks?.[requester]).toMatchObject({ requesterNodeId: requester });
    for (const store of [viewer, absent, malformed]) {
      expect(store.handle.doc()?.pendingKnocks?.[requester]).toBeUndefined();
    }
    expect(onRelayed.mock.calls.map(([info]) => info)).toEqual([
      { canvasDocId: member.handle.documentId, requesterNodeId: requester, relayedBy: relay },
      { canvasDocId: admin.handle.documentId, requesterNodeId: requester, relayedBy: relay },
    ]);
  });

  it("rejects a nonfriend and a requester sending their own gossip entry", async () => {
    const repo = createTestRepo();
    const store = CanvasStore.create(repo);
    store.setRole(relay, "member");
    const message = { pendingKnocks: [knock(store.handle.documentId, relay)] };
    const onRelayed = vi.fn();

    setFriends();
    await mergeGossipDigestKnocks(repo, { pendingKnocks: [knock(store.handle.documentId)] }, relay, onRelayed);
    setFriends(relay);
    await mergeGossipDigestKnocks(repo, message, relay, onRelayed);

    expect(store.doc().pendingKnocks ?? {}).toEqual({});
    expect(onRelayed).not.toHaveBeenCalled();
  });

  it("accepts a valid Automerge scalar-string role", async () => {
    const repo = createTestRepo();
    const store = CanvasStore.create(repo);
    store.handle.change((doc) => {
      doc.acl = {};
      Reflect.set(doc.acl, relay, { role: new ImmutableString("admin") });
    });
    setFriends(relay);

    await mergeGossipDigestKnocks(repo, { pendingKnocks: [knock(store.handle.documentId)] }, relay);

    expect(store.doc().pendingKnocks?.[requester]).toBeDefined();
  });

  it("preserves a valid carried RFC3339 timestamp", async () => {
    const repo = createTestRepo();
    const store = CanvasStore.create(repo);
    store.setRole(relay, "member");
    setFriends(relay);
    const carriedTimestamp = "2026-01-02T03:04:05.123+01:30";
    const entry = knock(store.handle.documentId);
    entry.knockedAt = carriedTimestamp;

    await mergeGossipDigestKnocks(repo, { pendingKnocks: [entry] }, relay);

    expect(store.doc().pendingKnocks?.[requester]?.knockedAt).toBe(carriedTimestamp);
  });

  it("normalizes valid lowercase RFC3339 separators", async () => {
    const repo = createTestRepo();
    const store = CanvasStore.create(repo);
    store.setRole(relay, "member");
    setFriends(relay);
    const entry = knock(store.handle.documentId);
    entry.knockedAt = "2026-01-02t03:04:05z";

    await mergeGossipDigestKnocks(repo, { pendingKnocks: [entry] }, relay);

    expect(store.doc().pendingKnocks?.[requester]?.knockedAt).toBe("2026-01-02T03:04:05Z");
  });

  it("uses receipt time for malformed or pre-epoch timestamps", async () => {
    const repo = createTestRepo();
    const carriedTimestamps: Array<string | undefined> = [
      "2026-02-31T03:04:05Z",
      undefined,
      "2026-01-02T03:04:60Z",
      "1969-12-31T23:59:59.999Z",
    ];
    const stores = carriedTimestamps.map(() => CanvasStore.create(repo));
    for (const store of stores) store.setRole(relay, "member");
    setFriends(relay);
    const entries = stores.map((store, index) => {
      const entry = knock(store.handle.documentId);
      const carried = carriedTimestamps[index];
      if (carried === undefined) Reflect.deleteProperty(entry, "knockedAt");
      else entry.knockedAt = carried;
      return entry;
    });
    const receivedAt = Date.now();

    await mergeGossipDigestKnocks(repo, { pendingKnocks: entries }, relay);

    const recordedTimes = stores.map((store) =>
      Date.parse(store.doc().pendingKnocks?.[requester]?.knockedAt ?? "")
    );
    expect(recordedTimes.every((timestamp) => timestamp >= receivedAt && timestamp <= Date.now())).toBe(
      true
    );
  });

  it("rechecks friendship after opening a canvas", async () => {
    const repo = createTestRepo();
    const store = CanvasStore.create(repo);
    store.setRole(relay, "admin");
    setFriends(relay);
    vi.spyOn(CanvasStore, "open").mockImplementation(async () => {
      setFriends();
      return store;
    });

    await mergeGossipDigestKnocks(repo, { pendingKnocks: [knock(store.handle.documentId)] }, relay);

    expect(store.doc().pendingKnocks ?? {}).toEqual({});
  });

  it.each(["acl", "entry", "role"] as const)("rejects conflicting %s values", async (level) => {
    const repo = createTestRepo();
    const store = CanvasStore.create(repo);
    if (level !== "acl") {
      store.handle.change((doc) => {
        doc.acl = level === "role" ? { [relay]: { role: "viewer" } } : {};
      });
    }
    const other = repo.clone(store.handle);
    const setRole = (role: "member" | "admin") => (doc: NonNullable<ReturnType<typeof store.handle.doc>>) => {
      if (level === "acl") doc.acl = { [relay]: { role } };
      else if (level === "entry") doc.acl![relay] = { role };
      else doc.acl![relay].role = role;
    };
    store.handle.change(setRole("member"));
    other.change(setRole("admin"));
    store.handle.merge(other);
    const doc = store.handle.doc()!;
    const conflicts = level === "acl"
      ? getConflicts(doc, "acl")
      : level === "entry"
        ? getConflicts(doc.acl!, relay)
        : getConflicts(doc.acl![relay], "role");
    expect(conflicts).toBeDefined();
    setFriends(relay);

    await mergeGossipDigestKnocks(repo, { pendingKnocks: [knock(store.handle.documentId)] }, relay);

    expect(store.handle.doc()?.pendingKnocks?.[requester]).toBeUndefined();
  });

  it("logs malformed entries and authorization lookup failures", async () => {
    const repo = createTestRepo();
    const store = CanvasStore.create(repo);
    setFriends(relay);
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    vi.spyOn(CanvasStore, "open").mockRejectedValue(new Error("lookup failed"));

    await mergeGossipDigestKnocks(repo, {
      pendingKnocks: [knock(""), knock(store.handle.documentId)],
    }, relay);

    expect(warn).toHaveBeenCalledWith(expect.anything(), "gossip digest: malformed knock relay entry");
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      "failed to merge gossip-relayed knock:",
      expect.objectContaining({ message: "lookup failed" })
    );
    expect(store.handle.doc()?.pendingKnocks?.[requester]).toBeUndefined();
  });
});

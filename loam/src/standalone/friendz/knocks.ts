// canvas knock handlers, knock gossip merge, approve and decline; a leaf module.

import type { DocumentId, Repo } from "@automerge/automerge-repo";
import { getConflicts, getObjectId, isImmutableString } from "@automerge/automerge";
import { log } from "@freqhole/reliquary/utils";
import type { InvitableRole } from "../../canvas/canvas-doc";
import { CanvasStore } from "../../canvas/canvas-store";
import { isFriend } from "../../p2p/friendz-bridge";
import type { FriendzProtocol, GossipDigestMessage } from "../../p2p/friends-protocol";
import type { IrohNetworkAdapter } from "../../p2p/iroh-network-adapter";
import { playNewMessageSound } from "../../sfx";
import type { MessagezDocLike } from "../../storage/local-kv-doc";
import type { SocialDoc } from "../../../widgets/narthex/social/types";
import { TAG } from "./shared";

// ---------------------------------------------------------------------------
// knock (access request) handling — docs/knock-and-hub-relay-plan.md
//
// exported as standalone functions (rather than inlined into
// `initFriendzWiring()` above) so they can be exercised directly in tests
// without needing the full narthex/social/messagez setup that function
// requires, and so a later UI task can call `approveKnock()`/`declineKnock()`
// directly once a messagez inbox row exists for knocks.
// ---------------------------------------------------------------------------

/**
 * relay-attribution info for a knock that was recorded on this peer as a
 * result of someone else's action — either a directly-received
 * `canvas-knock` message whose sender isn't the requester themselves, or a
 * knock merged in from a gossip digest (which is *always* relayed, by
 * construction — the digest sender is never the requester). `PendingCanvasKnock`
 * (canvas-doc.ts, phase 1) deliberately has no persisted `relayedBy` field,
 * so this is surfaced as an optional callback instead — good enough for a
 * future hub-relay UI (or, today, tests) to observe attribution without
 * needing a bigger identity/attribution model yet (see the plan doc's
 * "known, deliberately-deferred gap" note on multi-device identity).
 */
export interface KnockRelayInfo {
  canvasDocId: string;
  requesterNodeId: string;
  /** node id that actually delivered this knock to us. */
  relayedBy: string;
}

export interface KnockHandlersDeps {
  protocol: FriendzProtocol;
  repo: Repo;
  irohAdapter: IrohNetworkAdapter;
  localNodeId: string;
  /** the narthex doc's id, if known — used to find and clear the matching
   *  canvas-card widget's `accessRequestedAt` when a `canvas-knock-decline`
   *  arrives, mirroring `wireAclChangeHandlers()`'s narthex-widget lookup
   *  above. optional so tests exercising the ack/relay paths don't need a
   *  full narthex doc set up. */
  narthexDocId?: string;
  /** the messagez doc's handle, if ready — used to mark a matching
   *  `accessRequests` outbox entry (see `requestCanvasAccess()`, boot.ts)
   *  delivered once its `canvas-knock-ack` arrives, mirroring the existing
   *  canvas-invite outbox's `onCanvasInviteAck` handling above. */
  messagezHandle?: MessagezDocLike | null;
  /** the local social doc, if known — used only to gate the "new message"
   *  sound effect (see src/sfx/index.ts) on the user's
   *  `soundEffectsMessagesEnabled` preference. optional so tests exercising
   *  the ack/relay paths without a full narthex/social setup don't need one. */
  sDoc?: SocialDoc;
  /** see `KnockRelayInfo`'s doc comment. only fires for the *direct*
   *  `canvas-knock` relay case (sender != requester); gossip-digest-merged
   *  knocks fire it via `mergeGossipDigestKnocks()`'s own parameter instead,
   *  since that's a separate entry point not wired through here (see
   *  `initFriendzWiring()`'s `onGossipDigest` handler). */
  onKnockRelayed?: (info: KnockRelayInfo) => void;
  /** fires on the requester's side when a `canvas-knock-ack` arrives — the
   *  delivery confirmation `CanvasKnockAckMessage` exists for (section 4).
   *  no persisted UI state to update yet (section 7.1 is a later phase),
   *  so this is the only way to observe it today — useful for tests that
   *  need a deterministic "the knock was actually processed" signal
   *  instead of an arbitrary wait. */
  onKnockAcked?: (info: { knockId: string; canvasDocId: string; ackerNodeId: string }) => void;
  /** fires on the requester's side when a `canvas-knock-approve` arrives —
   *  i.e. access was actually granted (see `onCanvasKnockApprove` below for
   *  why this is a notification, not the grant itself). lets a caller
   *  retry opening the canvas automatically instead of leaving the user to
   *  notice and manually retry — see boot.ts's `handleKnockApproved()`. */
  onKnockApproved?: (info: { canvasDocId: string; role: InvitableRole }) => void;
}

/**
 * wire the four `canvas-knock*` message handlers onto `protocol`. mirrors
 * the existing `onCanvasInvite`/`onCanvasInviteAccept`/`onCanvasInviteDecline`
 * handlers in `initFriendzWiring()` above — see docs/knock-and-hub-relay-plan.md
 * sections 4-6 for the full message/behavior spec.
 */
export function wireKnockHandlers(deps: KnockHandlersDeps): void {
  const {
    protocol,
    repo,
    irohAdapter,
    localNodeId,
    narthexDocId,
    messagezHandle,
    sDoc,
    onKnockRelayed,
    onKnockAcked,
    onKnockApproved,
  } = deps;

  // admin (or relay peer)'s side: record the knock into whichever canvas
  // doc it refers to, then ack whoever actually sent us this message — that
  // may be a relay hop, not the original requester, since that's who we
  // have a live stream to right now.
  protocol.onCanvasKnock = (msg, fromNodeId) => {
    (async () => {
      log.debug(
        TAG,
        "received canvas knock from:",
        fromNodeId.slice(0, 16) + "...",
        "requester:",
        msg.requesterNodeId.slice(0, 16) + "...",
        "canvas:",
        msg.canvasDocId.slice(0, 16) + "..."
      );

      let store: CanvasStore;
      try {
        store = await CanvasStore.open(repo, msg.canvasDocId as DocumentId);
      } catch (err) {
        log.warn(
          TAG,
          "cannot open canvas doc for knock, dropping:",
          msg.canvasDocId.slice(0, 16) + "...",
          err
        );
        return;
      }

      store.recordKnock(msg.requesterNodeId, msg.requesterUsername, msg.message, msg.knockId);

      if (sDoc?.current.soundEffectsMessagesEnabled !== false) {
        playNewMessageSound();
      }

      if (fromNodeId !== msg.requesterNodeId) {
        onKnockRelayed?.({
          canvasDocId: msg.canvasDocId,
          requesterNodeId: msg.requesterNodeId,
          relayedBy: fromNodeId,
        });
      }

      protocol
        .sendCanvasKnockAck(fromNodeId, {
          knockId: msg.knockId,
          canvasDocId: msg.canvasDocId,
          ackerNodeId: localNodeId,
        })
        .catch((err) => {
          log.warn(TAG, "failed to send knock ack:", err);
        });
    })();
  };

  // requester's side: a delivery confirmation. mark the matching
  // `accessRequests` outbox entry delivered (mirrors `onCanvasInviteAck`'s
  // outbox update above) so `onPeerBecameOnline`'s retry logic below stops
  // resending it, then notify any live UI listener.
  protocol.onCanvasKnockAck = (msg, fromNodeId) => {
    log.debug(
      TAG,
      "received knock ack from:",
      fromNodeId.slice(0, 16) + "...",
      "acker:",
      msg.ackerNodeId.slice(0, 16) + "...",
      "canvas:",
      msg.canvasDocId.slice(0, 16) + "..."
    );
    if (messagezHandle) {
      messagezHandle.change((draft: any) => {
        for (const req of draft.accessRequests ?? []) {
          if (req.knockId === msg.knockId) {
            req.delivered = true;
            req.ackerNodeId = msg.ackerNodeId;
          }
        }
      });
    }
    onKnockAcked?.({ knockId: msg.knockId, canvasDocId: msg.canvasDocId, ackerNodeId: msg.ackerNodeId });
  };

  // requester's side: a notification, NOT a grant. the approving admin
  // already wrote our new role into *their* copy of the canvas doc via
  // `CanvasStore.setRole()` (see `approveKnock()` below) — that's the real
  // grant, and it reaches us via normal automerge sync, never by acting on
  // this message's contents (granting ourselves access here would mean
  // trusting our own unverified claim, exactly what this design avoids —
  // see docs/knock-and-hub-relay-plan.md section 6). all this handler does
  // is make sure we're connected to whoever can give us the doc, so that
  // sync actually has a path to deliver the real `.acl` change.
  protocol.onCanvasKnockApprove = (msg, fromNodeId) => {
    log.debug(
      TAG,
      "received knock approve from:",
      fromNodeId.slice(0, 16) + "...",
      "canvas:",
      msg.canvasDocId.slice(0, 16) + "...",
      "role:",
      msg.role
    );

    // force a genuine disconnect + reconnect rather than a bare addPeer():
    // this approval can follow an earlier, denied/unresolved knock or join
    // attempt against the same peer whose underlying connection never
    // actually dropped (a sync-level denial isn't a transport-level
    // disconnect) — a bare addPeer() against an already-open stream is a
    // no-op (see IrohNetworkAdapter.addPeer's `streams.has` guard) and
    // never gives automerge-repo's synchronizer a fresh peer event, so it
    // never re-evaluates whether this doc can now be shared. forgetPeer()
    // always emits peer-disconnected (even with no live stream), so the
    // reconnect below is guaranteed to be a genuine one.
    irohAdapter.forgetPeer(fromNodeId);
    irohAdapter.addPeer(fromNodeId).catch(() => {
      // best effort — the requester may not be able to dial back yet
    });
    if (msg.approverNodeId && msg.approverNodeId !== fromNodeId) {
      irohAdapter.forgetPeer(msg.approverNodeId);
      irohAdapter.addPeer(msg.approverNodeId).catch(() => {
        // best effort
      });
    }
    repo.find(msg.canvasDocId as DocumentId).catch(() => {
      // best effort — sync will catch up once a connection lands
    });

    onKnockApproved?.({ canvasDocId: msg.canvasDocId, role: msg.role });
  };

  // requester's side: the owner explicitly declined the request. mark the
  // outbox entry declined (mirrors the ack update above) and clear the
  // matching canvas-card's `accessRequestedAt` so its pill drops the
  // clickable guard — the requester sees "access declined" and can send a
  // fresh knock rather than being stuck on "request sent" forever.
  protocol.onCanvasKnockDecline = (msg, fromNodeId) => {
    log.debug(
      TAG,
      "received knock decline from:",
      fromNodeId.slice(0, 16) + "...",
      "canvas:",
      msg.canvasDocId.slice(0, 16) + "..."
    );

    if (messagezHandle) {
      messagezHandle.change((draft: any) => {
        for (const req of draft.accessRequests ?? []) {
          if (req.knockId === msg.knockId) {
            req.declined = true;
          }
        }
      });
    }

    if (!narthexDocId) return;
    try {
      const narthexHandle = repo.handles[narthexDocId as any];
      const narthexDoc = narthexHandle?.doc();
      if (!narthexDoc?.widgets) return;

      for (const [, card] of Object.entries(narthexDoc.widgets) as any[]) {
        if (card?.type !== "canvas-card") continue;
        if ((card.props as any)?.canvasDocId !== msg.canvasDocId) continue;
        if (!card.docId) continue;

        const cardHandle = repo.handles[card.docId as any];
        if (!cardHandle) continue;

        cardHandle.change((draft: any) => {
          draft.accessRequestedAt = "";
          draft.accessDeclined = true;
        });
      }
    } catch (err) {
      log.warn(TAG, "failed to update canvas card after knock decline:", err);
    }
  };
}

/**
 * merge a gossip digest's pending-knock entries into our own local copies
 * of the referenced canvas docs. best-effort per entry — silently skips any
 * canvas we don't hold (mirrors the try/catch-per-canvas pattern used
 * throughout `computeAndSendGossipDigest`/`onGossipDigest` above). safe to
 * call repeatedly with overlapping entries: `CanvasStore.recordKnock()` is
 * itself idempotent on the requester's node id.
 *
 * exported (not just inlined into `initFriendzWiring()`'s `onGossipDigest`
 * handler) so it can be exercised directly in tests without needing the
 * full narthex/social/messagez setup that function requires.
 */
export async function mergeGossipDigestKnocks(
  repo: Repo,
  msg: Pick<GossipDigestMessage, "pendingKnocks">,
  fromNodeId: string,
  onKnockRelayed?: (info: KnockRelayInfo) => void
): Promise<void> {
  // defensive: a digest missing this field entirely (rather than an empty
  // array) should degrade to "nothing to merge", not crash — this exact
  // gap (reliquary's hub-constructed GossipDigest messages omitted
  // `pendingKnocks` until it was added to that Rust struct) used to throw
  // "msg.pendingKnocks is not iterable" here and abort the whole digest,
  // even the parts (canvasUpdates/pendingInvites/profiles) that were fine.
  if (!Array.isArray(msg.pendingKnocks)) {
    log.warn(TAG, "gossip digest: pendingKnocks missing or not an array, skipping knock merge");
    return;
  }
  for (const knock of msg.pendingKnocks) {
    try {
      if (
        typeof fromNodeId !== "string" ||
        !fromNodeId.trim() ||
        !knock ||
        typeof knock.requesterNodeId !== "string" ||
        !knock.requesterNodeId.trim() ||
        typeof knock.canvasDocId !== "string" ||
        !knock.canvasDocId.trim()
      ) {
        log.warn(TAG, "gossip digest: malformed knock relay entry");
        continue;
      }
      if (fromNodeId === knock.requesterNodeId || !isFriend(fromNodeId)) continue;

      const store = await CanvasStore.open(repo, knock.canvasDocId as DocumentId);
      const doc = store.handle.doc();
      if (!doc) {
        log.warn(TAG, "gossip digest: canvas unavailable for knock relay");
        continue;
      }
      if (getConflicts(doc, "acl")) {
        log.warn(TAG, "gossip digest: conflicting canvas ACL for knock relay");
        continue;
      }
      const acl = doc.acl;
      if (acl === undefined) continue;
      if (!acl || typeof acl !== "object" || Array.isArray(acl) || !getObjectId(acl)) {
        log.warn(TAG, "gossip digest: malformed canvas ACL for knock relay");
        continue;
      }
      if (getConflicts(acl, fromNodeId)) {
        log.warn(TAG, "gossip digest: conflicting canvas ACL entry for knock relay");
        continue;
      }
      const entry = acl[fromNodeId];
      if (entry === undefined) continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry) || !getObjectId(entry)) {
        log.warn(TAG, "gossip digest: malformed canvas ACL entry for knock relay");
        continue;
      }
      if (getConflicts(entry, "role")) {
        log.warn(TAG, "gossip digest: conflicting canvas role for knock relay");
        continue;
      }
      const rawRole: unknown = entry.role;
      const role = typeof rawRole === "string"
        ? rawRole
        : isImmutableString(rawRole) ? rawRole.toString() : undefined;
      if (role !== "viewer" && role !== "member" && role !== "admin") {
        log.warn(TAG, "gossip digest: malformed canvas role for knock relay");
        continue;
      }
      if (!isFriend(fromNodeId) || role === "viewer") continue;

      store.recordKnock(
        knock.requesterNodeId,
        knock.requesterUsername,
        knock.message,
        knock.knockId,
        knock.knockedAt
      );
      log.debug(
        TAG,
        "gossip digest: merged pending knock for canvas:",
        knock.canvasDocId.slice(0, 16) + "...",
        "requester:",
        knock.requesterNodeId.slice(0, 16) + "...",
        "relayed via:",
        fromNodeId.slice(0, 16) + "..."
      );
      onKnockRelayed?.({
        canvasDocId: knock.canvasDocId,
        requesterNodeId: knock.requesterNodeId,
        relayedBy: fromNodeId,
      });
    } catch (err) {
      log.warn(TAG, "failed to merge gossip-relayed knock:", err);
    }
  }
}
export interface ApproveKnockDeps {
  protocol: FriendzProtocol;
  store: CanvasStore;
  socialDoc: SocialDoc;
  localNodeId: string;
}

/**
 * approve a pending knock: grants canvas access, records the decision, and
 * establishes a friend relationship with the requester — "approving a knock
 * does two things at once" (docs/knock-and-hub-relay-plan.md section 6).
 *
 * exported for a later UI task to call directly (e.g. a messagez inbox
 * "approve" button, not built yet) — nothing calls this yet.
 *
 * - `store.setRole()` grants access on *our own* copy of the doc; the
 *   requester's side receives it via normal automerge sync, not by acting
 *   on the `canvas-knock-approve` message this sends (see
 *   `onCanvasKnockApprove` above — that's a notification, not a grant).
 * - the friend relationship reuses the existing `friend-accept` message and
 *   handler (`protocol.onFriendAccept`, already wired for ordinary friend
 *   requests) rather than inventing a knock-specific mechanism, per section
 *   6's guidance. we add the requester to our own friends list directly
 *   (mirrors what `onFriendAccept` does for the *other* side of a normal
 *   handshake, since we're not reacting to an incoming accept here) and
 *   send them a `friend-accept` — their existing `onFriendAccept` handler
 *   adds us back, with no knock-specific code needed on their side.
 * - sends `canvas-knock-approve` to the requester best-effort (direct if
 *   reachable; otherwise it just doesn't land yet and relies on the normal
 *   gossip-relay path, same as invite accept/decline notifications) — the
 *   real grant already happened in step 1 and doesn't depend on this
 *   message landing.
 */
export async function approveKnock(
  deps: ApproveKnockDeps,
  requesterNodeId: string,
  role: InvitableRole
): Promise<void> {
  const { protocol, store, socialDoc, localNodeId } = deps;

  // only an admin may decide a knock — previously unenforced anywhere
  // (any peer viewing the canvas, including a mere viewer, could grant
  // access to a stranger). defense in depth: the messagez widget's own
  // approve/reject/ignore buttons are also hidden for non-admins (see
  // `messagez-widget.ts`), but this is the real chokepoint since it's the
  // function that actually grants the role.
  if (!store.isAdmin(localNodeId)) {
    throw new Error(TAG + " approveKnock: local peer is not an admin on this canvas");
  }

  const knock = store.doc().pendingKnocks?.[requesterNodeId];

  store.setRole(requesterNodeId, role);
  store.addKnockDecision(requesterNodeId, localNodeId, "approve", role);

  // diagnostic: confirm the acl write actually landed on THIS canvas's
  // doc, keyed by the exact requesterNodeId - added while chasing a bug
  // report where a knock approval appeared to succeed (no errors, a
  // "knock approve" notification reached the requester) but the
  // requester's own copy of the canvas never became accessible. if the
  // logged role here doesn't match `role`, or the canvas doc id looks
  // wrong, that's the smoking gun; if it DOES match, the problem is
  // downstream of this write (sync/network layer - see
  // canvas-scoped-share-policy.ts's matching diagnostic log).
  log.debug(
    TAG,
    "approveKnock: wrote acl role",
    "canvas:",
    store.handle.documentId.slice(0, 16) + "...",
    "requester:",
    requesterNodeId.slice(0, 16) + "...",
    "role:",
    role,
    "readback:",
    store.getRole(requesterNodeId)
  );

  const alreadyFriend = (socialDoc.current.friends ?? []).some((f) =>
    f.nodeIds?.some((n) => n.nodeId === requesterNodeId)
  );
  if (!alreadyFriend) {
    const requesterUsername = knock?.requesterUsername ?? "";
    socialDoc.change((draft) => {
      if (!draft.friends) draft.friends = [];
      draft.friends.push({
        id: crypto.randomUUID(),
        alias: "",
        username: requesterUsername,
        group: "default",
        nodeIds: [
          {
            nodeId: requesterNodeId,
            addedAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString(),
            username: requesterUsername,
            bio: "",
            avatarDataUrl: "",
            profileDocId: "",
            profileUpdatedAt: "",
          },
        ],
        createdAt: new Date().toISOString(),
        // a knock requester being approved here isn't (as far as this code
        // knows) a hub — hub status only ever arrives via the isHub flag on
        // a friend-request/friend-accept message (see wireFriendHandlers()).
        isHub: false,
      });
    });
  }

  await protocol.sendFriendAccept(requesterNodeId).catch((err) => {
    log.warn(
      TAG,
      "approveKnock: sendFriendAccept failed for",
      requesterNodeId.slice(0, 16) + "...",
      err
    );
  });

  await protocol
    .sendCanvasKnockApprove(requesterNodeId, {
      knockId: crypto.randomUUID(),
      canvasDocId: store.handle.documentId,
      approverNodeId: localNodeId,
      role,
    })
    .catch((err) => {
      log.warn(
        TAG,
        "approveKnock: sendCanvasKnockApprove failed for",
        requesterNodeId.slice(0, 16) + "...",
        err
      );
    });
}

export interface DeclineKnockDeps {
  protocol: FriendzProtocol;
  store: CanvasStore;
  localNodeId: string;
}

/**
 * decline a pending knock: records a real, deliberate "reject" (section
 * 3.1a — distinct from the client-local "ignore" dismissal, which isn't
 * built in this pass at all) and notifies the requester.
 *
 * exported for a later UI task to call directly — nothing calls this yet.
 */
export async function declineKnock(
  deps: DeclineKnockDeps,
  requesterNodeId: string
): Promise<void> {
  const { protocol, store, localNodeId } = deps;

  // same admin-only gate as approveKnock() above.
  if (!store.isAdmin(localNodeId)) {
    throw new Error(TAG + " declineKnock: local peer is not an admin on this canvas");
  }

  store.addKnockDecision(requesterNodeId, localNodeId, "decline");

  await protocol
    .sendCanvasKnockDecline(requesterNodeId, {
      knockId: crypto.randomUUID(),
      canvasDocId: store.handle.documentId,
      declinerNodeId: localNodeId,
    })
    .catch((err) => {
      log.warn(
        TAG,
        "declineKnock: sendCanvasKnockDecline failed for",
        requesterNodeId.slice(0, 16) + "...",
        err
      );
    });
}

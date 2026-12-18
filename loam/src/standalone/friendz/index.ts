// composition root of the friendz wiring: builds the protocol and wires every handler.

import type { DocumentId, Repo } from "@automerge/automerge-repo";
import { log } from "@freqhole/reliquary/utils";
import { DEFAULT_ENSURE_ALPN } from "@freqhole/reliquary/ensure";
import type { CanvasDocument } from "../../canvas/canvas-doc";
import type { CanvasStore } from "../../canvas/canvas-store";
import type { ProfileStore } from "../../canvas/profile-doc";
import { resolveDocReadyCached } from "../../p2p/doc-ready";
import { initBridge, setGossipNowHook, setOutboundRequestHook } from "../../p2p/friendz-bridge";
import {
  FriendzProtocol,
  type BlobSeekMessage,
  type CanvasActivityEntry,
} from "../../p2p/friends-protocol";
import { getMiddenNode, getStoredIdentity } from "../../p2p/identity";
import {
  FRIENDZ_ALPN,
  type IrohNetworkAdapter,
  type MiddenStreamNode,
} from "../../p2p/iroh-network-adapter";
import { handleSkeinStream, createSkeinEnsureBlobHandler } from "../../p2p/skein-handler";
import { isTauriMode, TauriStreamNode } from "../../p2p/tauri-transport";
import { getBlobRecordByBlake3 } from "../../storage/blob-store";
import type { MessagezDocLike } from "../../storage/local-kv-doc";
import type { SocialState } from "../../../widgets/narthex/social/schema";
import type { SocialDoc } from "../../../widgets/narthex/social/types";
import { wireAclChangeHandlers } from "./acl-change";
import { wireFriendHandlers } from "./friend-requests";
import { wireKnockHandlers } from "./knocks";
import {
  createCanvasFederation,
  wireCanvasUpdateHandlers,
} from "./canvas-federation";
import { wireCanvasInviteHandlers } from "./canvas-invites";
import { wirePeerOnlineHandler } from "./presence";
import { wireProfileHandlers } from "./profile-handlers";
import { createGossipDigestSender, wireGossipDigestHandlers } from "./relay-digest";
import { FRIEND_REQUEST_TTL_DAYS, TAG, addDays, docHandleAsSocialDoc } from "./shared";

export interface FriendzWiringDeps {
  repo: Repo;
  irohAdapter: IrohNetworkAdapter;
  store: CanvasStore;
  narthexDocId: string;
  socialWidgetId: string;
  messagezWidgetId: string;
  socialDoc?: SocialDoc;
  /** optional pre-resolved messagez doc handle — when provided, skips the store lookup */
  messagezDocHandle?: MessagezDocLike;
  /** optional \u2014 when provided, our own profile-doc pointer (id +
   *  updatedAt) is included in outgoing profile-response replies and
   *  gossip digests (docs/hub-and-profile-plan.md section 6). omitted
   *  entirely (not "no profile") when not provided, e.g. contexts with no
   *  profile doc wired up yet. */
  profileStore?: ProfileStore;
}

export interface FriendzWiringResult {
  protocol: FriendzProtocol;
  socialDoc: SocialDoc;
  messagezDocHandle: MessagezDocLike | null;
  unsubs: Array<() => void>;
  flushCanvasUpdates: () => void;
}
/**
 * initialize the friends protocol and wire all event callbacks.
 * returns null if identity or social doc is not ready yet.
 */
export async function initFriendzWiring(
  deps: FriendzWiringDeps
): Promise<FriendzWiringResult | null> {
  const { repo, irohAdapter, store, narthexDocId, socialWidgetId, messagezWidgetId, profileStore } =
    deps;

  // in tauri mode, identity comes from the running iroh endpoint
  // in standalone mode, identity is stored in IndexedDB
  //
  // both branches use the same cheap, side-effect-free getStoredIdentity()
  // check and abort if no identity exists yet — this function is called
  // unconditionally on every boot (see boot.ts's initFriendzProtocol()), so
  // it must never be what causes a P2P identity to be generated. once the
  // user does generate one (ensureIdentity(), triggered by an explicit
  // action elsewhere), boot.ts's onIdentityChange retry logic calls this
  // again and it proceeds normally.
  const identity = await getStoredIdentity();
  if (!identity) {
    log.warn(TAG, "aborting: no stored identity yet");
    return null;
  }
  const localNodeId = identity.node_id;

  let sDoc: SocialDoc;

  if (deps.socialDoc) {
    sDoc = deps.socialDoc;
  } else {
    const socialEntry = store.getWidget(socialWidgetId);
    if (!socialEntry) {
      log.warn(
        TAG,
        "aborting: socialWidgetId not found in store, FRIENDZ_ALPN handler will NOT be registered",
        { socialWidgetId }
      );
      return null;
    }

    const socialHandle = await resolveDocReadyCached<any>(repo, socialEntry.docId as DocumentId, { context: "friendz-wiring: social doc" });
    if (!socialHandle) {
      log.warn(TAG, "aborting: social doc did not become ready", { docId: socialEntry.docId });
      return null;
    }
    sDoc = docHandleAsSocialDoc(socialHandle);
  }

  let messagezHandle: MessagezDocLike | null = null;

  if (deps.messagezDocHandle) {
    messagezHandle = deps.messagezDocHandle;
  } else {
    const messagezEntry = store.getWidget(messagezWidgetId);
    if (messagezEntry?.docId) {
      messagezHandle = await resolveDocReadyCached<any>(repo, messagezEntry.docId as DocumentId, { context: "friendz-wiring: messagez doc" });
    }
  }

  const profileVisibility = sDoc.current.profileVisibility ?? "friends";
  const friendRequestsFrom = sDoc.current.friendRequestsFrom ?? "everyone";

  const messagezDoc = messagezHandle?.doc();
  const canvasInvitesFrom = messagezDoc?.canvasInvitesFrom ?? "everyone";

  const getMidden = isTauriMode()
    ? async () => (await TauriStreamNode.create()) as MiddenStreamNode
    : async () => (await getMiddenNode()) as unknown as MiddenStreamNode;

  const protocol = new FriendzProtocol({
    getMidden,
    localNodeId,
    localUsername: sDoc.current.profile?.username ?? "anonymous",
    getLocalProfile: () => {
      const p = sDoc.current.profile;
      const base = {
        username: p?.username ?? "anonymous",
        bio: p?.bio ?? "",
        avatarDataUrl: p?.avatarDataUrl ?? "",
        ...(p?.accentColor !== undefined ? { accentColor: p.accentColor } : {}),
      };
      if (!profileStore) return base;
      const updatedAt = profileStore.updatedAt();
      return {
        ...base,
        profileDocId: profileStore.handle.documentId,
        ...(updatedAt ? { profileUpdatedAt: updatedAt } : {}),
      };
    },
    isFriend: (nodeId: string) => {
      const friends = sDoc.current.friends ?? [];
      return friends.some((f: any) => f.nodeIds?.some((n: any) => n.nodeId === nodeId));
    },
    // relaxes the profileVisibility === "friends" gate on incoming
    // profile-request messages so a peer with a still-pending (not yet
    // accepted) friend request can also pull our profile — without opening
    // "friends"-visibility to arbitrary strangers who haven't requested
    // anything at all.
    hasPendingRelationship: (nodeId: string) => {
      const pending = sDoc.current.pendingRequests ?? [];
      if (pending.some((r: any) => r.fromNodeId === nodeId)) return true;
      const outbound = sDoc.current.outboundRequests ?? [];
      return outbound.some((r: any) => r.toNodeId === nodeId);
    },
    profileVisibility,
    friendRequestsFrom,
    canvasInvitesFrom,
    getCanvasActivity: () => {
      try {
        const narthexHandle = repo.handles[narthexDocId as DocumentId];
        const narthexDoc = narthexHandle?.doc();
        if (!narthexDoc) return [];

        const entries: CanvasActivityEntry[] = [];

        for (const [_cardId, card] of Object.entries(narthexDoc.widgets ?? {}) as any[]) {
          if (card.type !== "canvas-card") continue;
          const canvasDocId = (card.props as any)?.canvasDocId;
          if (!canvasDocId) continue;

          let lastMod: string | null = null;

          try {
            const canvasHandle = repo.handles[canvasDocId as DocumentId];
            const canvasDoc = canvasHandle?.doc() as CanvasDocument | undefined;

            if (canvasDoc) {
              let widgetCount = 0;
              for (const [_wid, widget] of Object.entries(canvasDoc.widgets ?? {}) as any[]) {
                widgetCount++;
                if (!lastMod || (widget.lastModifiedAt && widget.lastModifiedAt > lastMod)) {
                  lastMod = widget.lastModifiedAt ?? null;
                }
              }

              // also check card-level metadata
              try {
                const cardHandle = repo.handles[card.docId as DocumentId];
                const cardDoc = cardHandle?.doc();
                if (cardDoc?.lastVisitedAt && (!lastMod || cardDoc.lastVisitedAt > lastMod)) {
                  lastMod = cardDoc.lastVisitedAt;
                }
              } catch {
                // ignore
              }

              entries.push({
                canvasDocId,
                lastModifiedAt: lastMod ?? "",
                widgetCount,
              });
            }
          } catch {
            // canvas doc not yet synced — skip
          }
        }

        return entries;
      } catch {
        return [];
      }
    },
  });

  // register ALPN handler for incoming friendz streams
  log.debug(
    TAG,
    "registering FRIENDZ_ALPN handler on irohAdapter, localNodeId:",
    localNodeId.slice(0, 16) + "..."
  );
  irohAdapter.registerAlpnHandler(FRIENDZ_ALPN, (stream) => {
    log.debug(
      TAG,
      "FRIENDZ_ALPN callback fired, peer:",
      stream.peer_node_id().slice(0, 16) + "...",
      "-> handing to protocol.handleStream"
    );
    protocol.handleStream(stream);
  });

  // register ALPN handlers for incoming skein/1 and freqhole/1 streams
  log.debug(TAG, "registering skein/1 and freqhole/1 handlers on irohAdapter");
  irohAdapter.registerAlpnHandler("skein/1", handleSkeinStream);
  irohAdapter.registerAlpnHandler(DEFAULT_ENSURE_ALPN, createSkeinEnsureBlobHandler());

  // collect unsub callbacks so the caller can tear everything down
  const unsubs: Array<() => void> = [];

  // --- wire event callbacks ---

  // extracted (mirrors wireKnockHandlers below) so the friend-entry-recording
  // logic — including the sticky hub-flag merge — is directly unit-testable
  // without the rest of initFriendzWiring's heavier setup (identity, midden,
  // narthex doc lookups, etc).
  wireFriendHandlers({ protocol, sDoc, profileStore });

  // incoming friend reject -> update outbound request status
  protocol.onFriendReject = (_msg, fromNodeId) => {
    sDoc.change((draft: any) => {
      if (draft.outboundRequests) {
        for (const req of draft.outboundRequests) {
          if (req.toNodeId === fromNodeId && req.status === "pending") {
            req.status = "rejected";
          }
        }
      }
    });
  };

  wireProfileHandlers({ protocol, sDoc, messagezHandle });

  wireCanvasInviteHandlers({ protocol, sDoc, messagezHandle, repo, irohAdapter, localNodeId });


  // ACL-change (role update / access revocation) handling — exported as a
  // standalone function (mirrors `wireKnockHandlers`/`wireFriendHandlers`
  // below) so it can be exercised directly in tests without the full
  // narthex/social/messagez setup this function requires.
  wireAclChangeHandlers({ protocol, repo, narthexDocId });

  // knock (access request) handling — mirrors the canvas-invite handlers
  // above; see `wireKnockHandlers()`'s doc comment for the full behavior.
  // exported as a standalone function (rather than inlined here) so it can
  // also be exercised directly in tests without needing the full narthex/
  // social/messagez setup this function requires.
  wireKnockHandlers({ protocol, repo, irohAdapter, localNodeId, narthexDocId, sDoc });


  // wire outbound requests through the bridge
  initBridge(protocol);

  // hook outbound request side-effects: track sent friend requests in social doc
  setOutboundRequestHook((targetNodeId: string, hintUsername?: string) => {
    sDoc.change((draft: any) => {
      if (!draft.outboundRequests) draft.outboundRequests = [];
      const exists = draft.outboundRequests.some((r: any) => r.toNodeId === targetNodeId);
      if (!exists) {
        const sentAt = new Date().toISOString();
        draft.outboundRequests.push({
          toNodeId: targetNodeId,
          // "" (not a literal "unknown") so the requests-tab UI's own
          // `outReq.toUsername || outReq.toNodeId.slice(0, 8)` fallback
          // actually kicks in — a truthy placeholder string defeated that
          // fallback entirely, showing the literal word "unknown" for
          // every outbound request until a real profile response arrived.
          // `hintUsername`, when the caller has one (e.g. a share link's
          // embedded owner username), seeds a real-looking name instead.
          toUsername: hintUsername ?? "",
          sentAt,
          expiresAt: addDays(sentAt, FRIEND_REQUEST_TTL_DAYS),
          status: "pending",
        });
      }
    });
  });

  const computeAndSendGossipDigest = createGossipDigestSender({ repo, sDoc, protocol, localNodeId, narthexDocId, profileStore });
  const { flushDirtyCanvasUpdates } = createCanvasFederation({ repo, store, protocol, sDoc, localNodeId, unsubs });


  // narthex doc metadata sync — best-effort, non-blocking: a null
  // narthexHandle/cardHandle here just skips the sync below, it never
  // throws or holds up boot (unlike ProfileStore.open()'s own hard
  // failure) — a timeout logged with this context is NOT what's stalling
  // boot, even though it may share the same underlying "no peer has
  // synced this doc's content yet" root cause as a real boot-blocking one.
  {
    const narthexHandle = await resolveDocReadyCached<any>(repo, narthexDocId as DocumentId, {
      context: "friendz-wiring: narthex metadata sync (non-blocking)",
    });
    const narthexDoc = narthexHandle?.doc();

    if (narthexHandle && narthexDoc) {
      // sync card props from canvas docs into narthex card metadata
      for (const [_cardId, card] of Object.entries(narthexDoc.widgets ?? {}) as any[]) {
        if (!card?.docId) continue;

        try {
          const cardHandle = await resolveDocReadyCached<any>(repo, card.docId as DocumentId, {
            context: "friendz-wiring: narthex card canvas doc (non-blocking)",
          });
          const cardDoc = cardHandle?.doc();

          if (cardDoc) {
            const lastVisited = cardDoc.lastVisitedAt as string | undefined;
            const currentKnown = card.lastVisitedAt;
            if (lastVisited && (!currentKnown || lastVisited > currentKnown)) {
              narthexHandle.change((draft: any) => {
                if (draft.widgets?.[_cardId]) {
                  draft.widgets[_cardId].lastVisitedAt = lastVisited;
                }
              });
            }
          }
        } catch {
          // canvas not synced yet
        }
      }
    }
  }

  // watch for social doc changes (to update protocol settings)
  const onSocialChange = (state: SocialState) => {
    const pv = state.profileVisibility ?? "friends";
    const frf = state.friendRequestsFrom ?? "everyone";
    protocol.setProfileVisibility(pv);
    protocol.setFriendRequestsFrom(frf);
  };
  const unsubSocial = sDoc.on("change", onSocialChange);
  unsubs.push(unsubSocial);

  // push identity updates to online friends and pending-relationship peers
  // whenever our own profile fields change (username, bio, avatarDataUrl,
  // accentColor). `sendIdentityUpdate` delivers the new values directly in
  // one message, so peers refresh immediately rather than waiting on the
  // gossip digest's pointer to prompt a follow-up profile fetch — that
  // slower path (below) still runs too, and is what eventually covers a
  // peer that's offline right now. debounced 2s so a username+bio+avatar
  // edit burst sends one push instead of three.
  //
  // TODO: this fans out one message per online friend/pending peer with no
  // rate limit beyond the 2s debounce — fine at today's friend-list scale,
  // but a circuit-breaker-style cap (e.g. max pushes per minute, or backing
  // off a peer that's repeatedly unreachable) is a wider connection-
  // protection concern worth revisiting once gossip/identity-push traffic
  // grows.
  {
    const profileSnapshot = () => {
      const p = sDoc.current.profile;
      return JSON.stringify({
        username: p?.username,
        bio: p?.bio,
        avatarDataUrl: p?.avatarDataUrl,
        accentColor: p?.accentColor,
      });
    };
    let lastSnap = profileSnapshot();
    let profilePushTimer: ReturnType<typeof setTimeout> | null = null;

    const onProfileChange = (_state: SocialState) => {
      const snap = profileSnapshot();
      if (snap === lastSnap) return;
      lastSnap = snap;

      if (profilePushTimer !== null) clearTimeout(profilePushTimer);
      profilePushTimer = setTimeout(() => {
        profilePushTimer = null;

        const targetNodeIds = new Set<string>();
        for (const friend of (sDoc.current.friends ?? []) as any[]) {
          for (const n of friend.nodeIds ?? []) {
            if (n.nodeId && n.nodeId !== localNodeId) targetNodeIds.add(n.nodeId);
          }
        }
        for (const r of (sDoc.current.pendingRequests ?? []) as any[]) {
          if (r.fromNodeId) targetNodeIds.add(r.fromNodeId);
        }
        for (const r of (sDoc.current.outboundRequests ?? []) as any[]) {
          if (r.toNodeId) targetNodeIds.add(r.toNodeId);
        }

        for (const nodeId of targetNodeIds) {
          if (!protocol.isOnline(nodeId)) continue;
          protocol.sendIdentityUpdate(nodeId).catch((err) => {
            log.debug(
              TAG,
              "profile push: sendIdentityUpdate failed for:",
              nodeId.slice(0, 16) + "...",
              err
            );
          });
        }

        // gossip digest still covers friends specifically — it carries the
        // profile-doc pointer alongside other digest content (canvas
        // updates, pending invites), which sendIdentityUpdate doesn't touch.
        const friends = sDoc.current.friends ?? [];
        for (const friend of friends as any[]) {
          for (const n of friend.nodeIds ?? []) {
            if (!n.nodeId || n.nodeId === localNodeId) continue;
            if (!protocol.isOnline(n.nodeId)) continue;
            computeAndSendGossipDigest(n.nodeId).catch((err) => {
              log.debug(
                TAG,
                "profile push: gossip digest failed for:",
                n.nodeId.slice(0, 16) + "...",
                err
              );
            });
          }
        }
      }, 2000);
    };

    const unsubProfilePush = sDoc.on("change", onProfileChange);
    unsubs.push(() => {
      if (profilePushTimer !== null) {
        clearTimeout(profilePushTimer);
        profilePushTimer = null;
      }
      unsubProfilePush();
    });
  }

  // watch for messagez doc changes
  if (messagezHandle) {
    const onMessagezChange = () => {
      const doc = messagezHandle!.doc();
      if (!doc) return;
      const cif = doc.canvasInvitesFrom ?? "everyone";
      protocol.setCanvasInvitesFrom(cif);
    };
    messagezHandle.on("change", onMessagezChange);
    unsubs.push(() => messagezHandle!.off("change", onMessagezChange));
  }

  // auto-connect to friends' node IDs
  const friends = sDoc.current.friends ?? [];
  for (const friend of friends as any[]) {
    const nodeIds = friend.nodeIds ?? [];
    for (const n of nodeIds) {
      if (n.nodeId && n.nodeId !== localNodeId) {
        irohAdapter.addPeer(n.nodeId).catch(() => {
          // silent — peer may be offline
        });
      }
    }
  }


  protocol.onAfterHeartbeatTick = (_friendNodeIds: string[]) => {
    flushDirtyCanvasUpdates();
  };


  // ask every currently-online friend for a fresh digest right now, rather
  // than waiting for one of them to transition online (see
  // `onPeerBecameOnline` below for the passive version of this). used right
  // after sending a friend request to a peer who isn't currently reachable,
  // and when viewing the profile of a friend who hasn't accepted yet — a
  // mutual friend/hub who's already online can relay the request and hand
  // back identity info sooner. wired into `friendz-bridge.ts` via
  // `setGossipNowHook()` so widgets can trigger it without depending on the
  // heavy iroh/canvas-store wiring in this module.
  setGossipNowHook(() => {
    const friends = sDoc.current.friends ?? [];
    const onlinePeers = protocol.getOnlinePeers();
    for (const peerNodeId of onlinePeers) {
      const isFriend = friends.some((f: any) =>
        f.nodeIds?.some((n: any) => n.nodeId === peerNodeId)
      );
      if (!isFriend) continue;
      computeAndSendGossipDigest(peerNodeId).catch((err) => {
        log.warn(TAG, "on-demand gossip digest failed for:", peerNodeId.slice(0, 16) + "...", err);
      });
    }
  });

  wirePeerOnlineHandler({ protocol, sDoc, localNodeId, messagezHandle, computeAndSendGossipDigest });

  wireCanvasUpdateHandlers({ protocol, repo, narthexDocId, localNodeId, messagezHandle });

  wireGossipDigestHandlers({ protocol, repo, sDoc, localNodeId, narthexDocId, profileStore, messagezHandle, computeAndSendGossipDigest });


  // handle incoming blob-seek queries from the hub — check local blob
  // availability and respond with blob-offer listing available hashes.
  protocol.onBlobSeek = async (msg: BlobSeekMessage, fromNodeId: string) => {
    if (!msg.needed || msg.needed.length === 0) return;

    log.debug(
      TAG,
      "received blob-seek from:",
      fromNodeId.slice(0, 16) + "...",
      "needed:",
      msg.needed.length
    );

    try {
      const available: string[] = [];

      for (const blake3Hash of msg.needed) {
        try {
          const record = await getBlobRecordByBlake3(blake3Hash);
          if (record) {
            available.push(blake3Hash);
          }
        } catch {
          // skip this hash on error
        }
      }

      log.debug(TAG, "blob-seek response:", available.length, "of", msg.needed.length, "available");

      if (available.length > 0) {
        await protocol.sendBlobOffer(fromNodeId, { available });
      }
    } catch (err) {
      log.warn(TAG, "blob-seek handler failed:", err);
    }
  };

  // start heartbeat (which sends presence + profile to connected peers)
  protocol.startHeartbeat(() => {
    const fs = sDoc.current.friends ?? [];
    const ids: string[] = [];
    for (const f of fs as any[]) {
      for (const n of f.nodeIds ?? []) {
        if (n.nodeId && n.nodeId !== localNodeId) ids.push(n.nodeId);
      }
    }
    return ids;
  });

  // when a friend connects at the transport level, probe them immediately
  // so we don't have to wait for the next heartbeat tick to discover them.
  const unsubPeerConnect = irohAdapter.onPeerConnect((peerId: string) => {
    // check if this peer is a known friend
    const currentFriends = sDoc.current.friends ?? [];
    const isFriendPeer = currentFriends.some((f: any) =>
      f.nodeIds?.some((n: any) => n.nodeId === peerId)
    );
    // also probe if we have a pending outbound request to this peer — they
    // may have just come back online and we need to deliver the request.
    const outbound = sDoc.current.outboundRequests ?? [];
    const hasPendingOutbound = outbound.some(
      (r: any) => r.toNodeId === peerId && r.status === "pending"
    );
    if (!isFriendPeer && !hasPendingOutbound) {
      log.debug(
        TAG,
        "peer connected but not a friend / no pending outbound, skipping probe:",
        peerId.slice(0, 16) + "..."
      );
      return;
    }

    // only probe if they're not already online (avoid redundant heartbeats)
    if (protocol.isOnline(peerId)) {
      log.debug(
        TAG,
        "peer connected but already online, skipping probe:",
        peerId.slice(0, 16) + "..."
      );
      return;
    }

    log.debug(TAG, "peer connected at transport, probing:", peerId.slice(0, 16) + "...");
    protocol.probePeer(peerId).catch(() => {
      // silent — probe is best-effort
    });
  });
  unsubs.push(unsubPeerConnect);

  // sent friend request tracking is handled by setOutboundRequestHook above

  // request profiles from connected friends on social doc change
  const friendsForProfiles = sDoc.current.friends ?? [];
  for (const friend of friendsForProfiles as any[]) {
    const nodeIds = friend.nodeIds ?? [];
    for (const n of nodeIds) {
      if (n.nodeId && n.nodeId !== localNodeId) {
        protocol.requestProfile(n.nodeId).catch(() => {
          // silent
        });
      }
    }
  }

  // periodically retry failed peer connections
  const unsubReconnect = irohAdapter.onConnectionStateChange(() => {
    // just trigger a re-render — the connection status widget reads live state
  });
  unsubs.push(unsubReconnect);

  // add protocol destroy to unsubs
  unsubs.push(() => protocol.destroy());

  return {
    protocol,
    socialDoc: sDoc,
    messagezDocHandle: messagezHandle,
    unsubs,
    flushCanvasUpdates: flushDirtyCanvasUpdates,
  };
}

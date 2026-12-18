// composition root of the friendz wiring: builds the protocol and wires every handler.

import type { DocumentId, Repo } from "@automerge/automerge-repo";
import { log } from "@freqhole/reliquary/utils";
import { DEFAULT_ENSURE_ALPN } from "@freqhole/reliquary/ensure";
import type { CanvasDocument } from "../../canvas/canvas-doc";
import type { CanvasStore } from "../../canvas/canvas-store";
import type { ProfileStore } from "../../canvas/profile-doc";
import { resolveDocReadyCached, watchDocReady } from "../../p2p/doc-ready";
import { initBridge, setGossipNowHook, setOutboundRequestHook } from "../../p2p/friendz-bridge";
import {
  FriendzProtocol,
  type BlobSeekMessage,
  type CanvasActivityEntry,
  type GossipDigestMessage,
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
import { playFriendOnlineSound, playNewMessageSound } from "../../sfx";
import type { SocialState } from "../../../widgets/narthex/social/schema";
import type { SocialDoc } from "../../../widgets/narthex/social/types";
import { wireAclChangeHandlers } from "./acl-change";
import {
  applyIncomingFriendRequest,
  applyRelayedOutboundRequestUpdate,
  pruneExpiredFriendRequestRelay,
  wireFriendHandlers,
} from "./friend-requests";
import { mergeGossipDigestKnocks, wireKnockHandlers } from "./knocks";
import { mergeGossipDigestProfiles } from "./profiles";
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

  // incoming profile response -> update friend's profile data
  protocol.onProfileResponse = (msg, fromNodeId) => {
    sDoc.change((draft: any) => {
      if (!draft.friends) return;
      for (const friend of draft.friends) {
        if (!friend.nodeIds) continue;
        let matched = false;
        for (const n of friend.nodeIds) {
          if (n.nodeId === fromNodeId) {
            matched = true;
            if (msg.username) n.username = msg.username;
            if (msg.bio !== undefined) n.bio = msg.bio;
            if (msg.avatarDataUrl !== undefined) n.avatarDataUrl = msg.avatarDataUrl;
            if (msg.accentColor !== undefined) n.accentColor = msg.accentColor;
            n.lastSeenAt = new Date().toISOString();
            // profile-doc pointer (docs/hub-and-profile-plan.md section 6)
            // — only overwrite if strictly newer, or the current entry has
            // no id yet at all, so a stale/incomplete late arrival can't
            // clobber a more recent value learned via gossip relay.
            if (
              msg.profileDocId &&
              (!n.profileDocId || (msg.profileUpdatedAt ?? "") > (n.profileUpdatedAt ?? ""))
            ) {
              n.profileDocId = msg.profileDocId;
              n.profileUpdatedAt = msg.profileUpdatedAt ?? "";
            }
          }
        }
        // also update the top-level friend.username so the display name
        // resolves correctly (friendDisplayName checks friend.username first).
        // alias is left alone — it's a user-controlled local label.
        if (matched && msg.username) {
          friend.username = msg.username;
        }
        // sticky hub flag (section 3.3): a fresh profile fetch can also be
        // how a missed/stale hub flag gets corrected - only ever set true,
        // never reset to false/undefined on a response that omits it.
        if (matched && msg.isHub === true && friend.isHub !== true) {
          friend.isHub = true;
        }
      }
      // also refresh a pending (inbound) or outbound request's display
      // fields, in case this profile-response was to a pending-relationship
      // probe rather than a confirmed friend (see hasPendingRelationship).
      for (const r of draft.pendingRequests ?? []) {
        if (r.fromNodeId !== fromNodeId) continue;
        if (msg.username) r.fromUsername = msg.username;
        if (msg.bio !== undefined) r.fromBio = msg.bio;
        if (msg.avatarDataUrl !== undefined) r.fromAvatarDataUrl = msg.avatarDataUrl;
        if (msg.accentColor !== undefined) r.fromAccentColor = msg.accentColor;
      }
      for (const r of draft.outboundRequests ?? []) {
        if (r.toNodeId !== fromNodeId) continue;
        if (msg.username) r.toUsername = msg.username;
        if (msg.bio !== undefined) r.toBio = msg.bio;
        if (msg.avatarDataUrl !== undefined) r.toAvatarDataUrl = msg.avatarDataUrl;
        if (msg.accentColor !== undefined) r.toAccentColor = msg.accentColor;
      }
    });
    // also refresh any canvas-share outbox entries sent to this node id —
    // separate doc from the social doc above, so a separate change() call.
    messagezHandle?.change((draft: any) => {
      for (const share of draft.shares ?? []) {
        if (share.toNodeId !== fromNodeId) continue;
        if (msg.username) share.toUsername = msg.username;
        if (msg.avatarDataUrl !== undefined) share.toAvatarDataUrl = msg.avatarDataUrl;
      }
    });
  };

  // incoming heartbeat -> update last seen
  protocol.onHeartbeat = (_msg, fromNodeId) => {
    sDoc.change((draft: any) => {
      if (!draft.friends) return;
      for (const friend of draft.friends) {
        if (!friend.nodeIds) continue;
        for (const n of friend.nodeIds) {
          if (n.nodeId === fromNodeId) {
            n.lastSeenAt = new Date().toISOString();
          }
        }
      }
    });
  };

  // proactive identity push (see friends-protocol.ts's sendIdentityUpdate) —
  // a peer sends this right after editing their own profile so friends and
  // pending-relationship peers refresh immediately instead of waiting for a
  // profile-request/gossip round-trip. refreshes whichever local record(s)
  // reference this node id: a friend's nodeIds entry, an inbound pending
  // request, and/or an outbound request we sent them.
  protocol.onIdentityUpdate = (msg, fromNodeId) => {
    sDoc.change((draft: any) => {
      for (const friend of draft.friends ?? []) {
        for (const n of friend.nodeIds ?? []) {
          if (n.nodeId !== fromNodeId) continue;
          if (msg.username !== undefined) n.username = msg.username;
          if (msg.bio !== undefined) n.bio = msg.bio;
          if (msg.avatarDataUrl !== undefined) n.avatarDataUrl = msg.avatarDataUrl;
          if (msg.accentColor !== undefined) n.accentColor = msg.accentColor;
          n.lastSeenAt = new Date().toISOString();
          if (msg.username) friend.username = msg.username;
        }
      }
      for (const r of draft.pendingRequests ?? []) {
        if (r.fromNodeId !== fromNodeId) continue;
        if (msg.username !== undefined) r.fromUsername = msg.username;
        if (msg.bio !== undefined) r.fromBio = msg.bio;
        if (msg.avatarDataUrl !== undefined) r.fromAvatarDataUrl = msg.avatarDataUrl;
        if (msg.accentColor !== undefined) r.fromAccentColor = msg.accentColor;
      }
      for (const r of draft.outboundRequests ?? []) {
        if (r.toNodeId !== fromNodeId) continue;
        if (msg.username !== undefined) r.toUsername = msg.username;
        if (msg.bio !== undefined) r.toBio = msg.bio;
        if (msg.avatarDataUrl !== undefined) r.toAvatarDataUrl = msg.avatarDataUrl;
        if (msg.accentColor !== undefined) r.toAccentColor = msg.accentColor;
      }
    });
    // also refresh any canvas-share outbox entries sent to this node id —
    // separate doc from the social doc above, so a separate change() call.
    messagezHandle?.change((draft: any) => {
      for (const share of draft.shares ?? []) {
        if (share.toNodeId !== fromNodeId) continue;
        if (msg.username !== undefined) share.toUsername = msg.username;
        if (msg.avatarDataUrl !== undefined) share.toAvatarDataUrl = msg.avatarDataUrl;
      }
    });
    log.debug(TAG, "applied identity-update from:", fromNodeId.slice(0, 16) + "...");
  };

  // canvas invite handling
  protocol.onCanvasInvite = (msg, fromNodeId) => {
    log.debug(
      TAG,
      "received canvas invite from:",
      fromNodeId.slice(0, 16) + "...",
      "canvas:",
      msg.canvasDocId.slice(0, 16) + "...",
      "origin:",
      msg.originNodeId.slice(0, 16) + "...",
      "title:",
      msg.canvasTitle,
      "messagezHandle?",
      !!messagezHandle
    );

    if (!messagezHandle) {
      log.warn(TAG, "no messagez handle — cannot write invite to inbox");
      return;
    }

    let isNewInvite = false;
    messagezHandle.change((draft: any) => {
      if (!draft.invites) draft.invites = [];

      // check for existing invite for same canvas from same origin — a
      // resend after the sender edits their profile updates identity
      // fields on the existing entry in place instead of duplicating it
      // (same de-dupe-and-refresh pattern as onFriendRequest below).
      const currentInbox = (draft.invites ?? []) as any[];
      const existing = currentInbox.find(
        (inv: any) => inv.canvasDocId === msg.canvasDocId && inv.fromNodeId === msg.originNodeId
      );

      if (existing) {
        existing.fromUsername = msg.originUsername ?? existing.fromUsername;
        if (msg.originBio !== undefined) existing.fromBio = msg.originBio;
        if (msg.originAvatarDataUrl !== undefined) existing.fromAvatarDataUrl = msg.originAvatarDataUrl;
        if (msg.originAccentColor !== undefined) existing.fromAccentColor = msg.originAccentColor;
        log.debug(TAG, "duplicate invite — refreshed identity fields on existing entry");
        return;
      }

      const inviteRecord = {
        id: crypto.randomUUID(),
        canvasDocId: msg.canvasDocId,
        canvasTitle: msg.canvasTitle ?? "",
        canvasDescription: msg.canvasDescription ?? "",
        canvasColor: typeof msg.canvasColor === "number" ? msg.canvasColor : 0,
        canvasPreviewUrl: msg.canvasPreviewUrl ?? "",
        fromNodeId: msg.originNodeId,
        fromUsername: msg.originUsername ?? "unknown",
        fromBio: msg.originBio ?? "",
        fromAvatarDataUrl: msg.originAvatarDataUrl ?? "",
        ...(msg.originAccentColor !== undefined ? { fromAccentColor: msg.originAccentColor } : {}),
        relayedBy: fromNodeId !== msg.originNodeId ? fromNodeId : "",
        role: msg.role,
        receivedAt: new Date().toISOString(),
        status: "pending" as const,
      };

      draft.invites.push(inviteRecord);
      isNewInvite = true;
      log.debug(
        TAG,
        "wrote invite to inbox — total invites:",
        draft.invites.length,
        "record:",
        JSON.stringify(inviteRecord)
      );
    });

    if (isNewInvite && sDoc.current.soundEffectsMessagesEnabled !== false) {
      playNewMessageSound();
    }

    // send ACK back to the sender
    protocol
      .sendCanvasInviteAck(fromNodeId, {
        inviteId: msg.inviteId,
        canvasDocId: msg.canvasDocId,
        ackerNodeId: localNodeId,
      })
      .catch((err) => {
        log.warn(TAG, "failed to send invite ACK:", err);
      });
  };

  protocol.onCanvasInviteAck = (msg, fromNodeId) => {
    log.debug(
      TAG,
      "received invite ACK from:",
      fromNodeId.slice(0, 16) + "...",
      "canvas:",
      msg.canvasDocId.slice(0, 16) + "..."
    );
    if (!messagezHandle) return;

    messagezHandle.change((draft: any) => {
      if (!draft.sentInviteAcks) draft.sentInviteAcks = [];
      draft.sentInviteAcks.push({
        inviteId: msg.inviteId,
        canvasDocId: msg.canvasDocId,
        ackerNodeId: fromNodeId,
      });
    });

    // update outbox: mark matching share as delivered
    messagezHandle.change((draft: any) => {
      if (!draft.shares) return;
      for (const share of draft.shares) {
        if (
          share.canvasDocId === msg.canvasDocId &&
          share.toNodeId === (msg.ackerNodeId || fromNodeId)
        ) {
          share.delivered = true;
        }
      }
    });
  };

  protocol.onCanvasInviteAccept = (msg, fromNodeId) => {
    log.debug(
      TAG,
      "received invite ACCEPT from:",
      fromNodeId.slice(0, 16) + "...",
      "canvas:",
      msg.canvasDocId.slice(0, 16) + "..."
    );
    if (!messagezHandle) return;

    messagezHandle.change((draft: any) => {
      if (!draft.shares) return;
      for (const share of draft.shares) {
        if (
          share.canvasDocId === msg.canvasDocId &&
          share.toNodeId === (msg.accepterNodeId || fromNodeId)
        ) {
          share.accepted = true;
          share.delivered = true; // accepting implies delivery
        }
      }
    });

    // mark the pending invite as accepted — do NOT remove it here. the
    // accepter hasn't necessarily connected yet (they still need to dial in
    // via iroh and write themselves into the canvas doc's `peers` map); if
    // we delete the invite now, it vanishes from the share dialog with no
    // "accepted, connecting…" state to show in the meantime. it gets
    // removed for real once the accepter shows up in `peers` (see
    // boot.ts's join/navigate flow, which already does this cleanup).
    try {
      const accepterId = msg.accepterNodeId || fromNodeId;
      const canvasHandle = repo.handles[msg.canvasDocId as any];
      if (canvasHandle) {
        canvasHandle.change((draft: any) => {
          const invite = draft.pendingInvites?.[accepterId];
          if (invite) {
            invite.accepted = true;
            invite.acceptedAt = new Date().toISOString();
          }
        });
      }
    } catch {
      // best effort
    }

    // establish automerge sync connection to the accepting peer so they can
    // pull the canvas doc. without this, the accepter has no way to get the doc
    // because they don't yet appear in the canvas peers map.
    const syncTargetId = msg.accepterNodeId || fromNodeId;
    irohAdapter.addPeer(syncTargetId).catch((err) => {
      log.warn(
        TAG,
        "failed to connect to accepting peer for sync:",
        syncTargetId.slice(0, 16) + "...",
        err
      );
    });
    log.debug(
      TAG,
      "initiated sync connection to accepting peer:",
      syncTargetId.slice(0, 16) + "..."
    );
  };

  protocol.onCanvasInviteDecline = (msg, fromNodeId) => {
    log.debug(
      TAG,
      "received invite DECLINE from:",
      fromNodeId.slice(0, 16) + "...",
      "canvas:",
      msg.canvasDocId.slice(0, 16) + "..."
    );
    if (!messagezHandle) return;

    messagezHandle.change((draft: any) => {
      if (!draft.shares) return;
      for (const share of draft.shares) {
        if (
          share.canvasDocId === msg.canvasDocId &&
          share.toNodeId === (msg.declinerNodeId || fromNodeId)
        ) {
          share.declined = true;
          share.delivered = true; // declining implies delivery
        }
      }
    });

    // clean up pendingInvites on the canvas doc — this peer declined
    try {
      const declinerId = msg.declinerNodeId || fromNodeId;
      const canvasHandle = repo.handles[msg.canvasDocId as any];
      if (canvasHandle) {
        canvasHandle.change((draft: any) => {
          if (draft.pendingInvites?.[declinerId]) {
            delete draft.pendingInvites[declinerId];
          }
        });
      }
    } catch {
      // best effort
    }
  };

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

  // --- canvas update federation: send side ---
  // track which canvas docs we're already watching (by per-widget docId)
  const watchedCanvasWidgets = new Set<string>();
  // canvases with changes since last heartbeat flush
  const dirtyCanvases = new Map<
    string,
    { canvasDocId: string; lastModified: string; widgetCount: number }
  >();

  // signature of the last digest actually sent to each peer (JSON of the
  // payload) - `computeAndSendGossipDigest` is now also called immediately
  // on receipt of an incoming digest (see `protocol.onGossipDigest` below),
  // so a peer's relay/enrichment can reach the original requester within
  // one round trip instead of waiting for the next online-transition. this
  // cache is what keeps that reply-on-receipt from turning into an
  // unbounded reply-to-a-reply loop: once both sides' payloads stop
  // changing, the second side's `computeAndSendGossipDigest` call is a
  // no-op.
  const lastSentDigestSignature = new Map<string, string>();

  /** attach a change listener to the canvas doc behind a canvas-card widget. */
  function watchCanvasForFederation(widgetDocId: string): void {
    if (watchedCanvasWidgets.has(widgetDocId)) return;
    watchedCanvasWidgets.add(widgetDocId);

    // resolve canvas doc id from the per-widget doc (async, fire-and-forget)
    (async () => {
      try {
        const cardHandle = await resolveDocReadyCached<Record<string, unknown>>(
          repo,
          widgetDocId as DocumentId
        );
        const cardDoc = cardHandle?.doc();
        const canvasDocId = cardDoc?.canvasDocId as string | undefined;
        if (!canvasDocId) return;

        // this listener lives for as long as the canvas card is watched,
        // so it uses the unbounded, event-driven watcher rather than a
        // bounded one-shot resolve: a canvas that's unreachable right now
        // should still start gossiping the moment it becomes reachable
        // later.
        const readyUnsub = watchDocReady<CanvasDocument>(
          repo,
          canvasDocId as DocumentId,
          (canvasHandle) => {
            const onChange = () => {
              const canvasDoc = canvasHandle.doc();
              if (!canvasDoc) return;

              // only gossip our own edits — prevents amplification of remote syncs
              if (canvasDoc.lastModifiedBy && canvasDoc.lastModifiedBy !== localNodeId) return;

              // count widgets and find latest modification timestamp
              let widgetCount = 0;
              let lastMod = canvasDoc.lastModified ?? "";
              for (const [, w] of Object.entries(canvasDoc.widgets ?? {}) as any[]) {
                widgetCount++;
                if (w.lastModifiedAt && w.lastModifiedAt > lastMod) {
                  lastMod = w.lastModifiedAt;
                }
              }

              dirtyCanvases.set(canvasDocId, {
                canvasDocId,
                lastModified: lastMod,
                widgetCount,
              });
            };

            canvasHandle.on("change", onChange);
            unsubs.push(() => canvasHandle.off("change", onChange));
          }
        );
        unsubs.push(readyUnsub);
      } catch (err) {
        log.warn(TAG, "failed to watch canvas for federation:", err);
      }
    })();
  }

  // attach watchers to existing canvas-card widgets
  const widgets = store.handle.doc()?.widgets ?? {};
  for (const [_id, widget] of Object.entries(widgets) as any[]) {
    if (!widget?.docId) continue;
    if (widget.type !== "canvas-card") continue;
    watchCanvasForFederation(widget.docId);
  }

  // watch for new canvas cards being added
  store.handle.on("change", () => {
    const doc = store.handle.doc();
    if (!doc) return;

    for (const [_id, widget] of Object.entries(doc.widgets ?? {}) as any[]) {
      if (!widget?.docId) continue;
      if (widget.type !== "canvas-card") continue;
      watchCanvasForFederation(widget.docId);
    }
  });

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

  /** flush pending dirty canvas update notifications to online peers.
   *  called from onAfterHeartbeatTick and also exposed for manual flush on navigation/close. */
  function flushDirtyCanvasUpdates(): void {
    if (dirtyCanvases.size === 0) return;

    const localUsername = sDoc.current.profile?.username ?? "anonymous";
    const onlinePeers = protocol.getOnlinePeers();

    for (const [, info] of dirtyCanvases) {
      try {
        const canvasHandle = repo.handles[info.canvasDocId as any];
        const canvasDoc = canvasHandle?.doc() as CanvasDocument | undefined;
        const peers = canvasDoc?.peers ?? {};

        // if the canvas was just deleted by us, send canvas-deleted instead of canvas-update
        if ((canvasDoc as any)?.deleted && (canvasDoc as any)?.deletedBy === localNodeId) {
          for (const peerNodeId of Object.keys(peers)) {
            if (peerNodeId === localNodeId) continue;
            if (!onlinePeers.includes(peerNodeId)) continue;

            protocol
              .sendCanvasDeleted(peerNodeId, {
                canvasDocId: info.canvasDocId,
                canvasTitle: (canvasDoc as any)?.title ?? "",
                deletedBy: localNodeId,
                deletedByUsername: localUsername,
                deleteMode: (canvasDoc as any)?.deleteMode ?? "soft",
                deletedAt: (canvasDoc as any)?.deletedAt ?? new Date().toISOString(),
              })
              .catch((err) => {
                log.warn(
                  TAG,
                  "canvas-deleted send failed for:",
                  peerNodeId.slice(0, 16) + "...",
                  err
                );
              });
          }
          continue; // skip the normal CanvasUpdate send
        }

        for (const peerNodeId of Object.keys(peers)) {
          if (peerNodeId === localNodeId) continue;
          if (!onlinePeers.includes(peerNodeId)) continue;

          protocol
            .sendCanvasUpdate(peerNodeId, {
              canvasDocId: info.canvasDocId,
              lastModifiedAt: info.lastModified,
              widgetCount: info.widgetCount,
              modifiedByNodeId: localNodeId,
              modifiedByUsername: localUsername,
            })
            .catch((err) => {
              log.warn(TAG, "canvas update send failed for:", peerNodeId.slice(0, 16) + "...", err);
            });
        }
      } catch (err) {
        log.warn(TAG, "failed to flush canvas update:", info.canvasDocId.slice(0, 16) + "...", err);
      }
    }

    dirtyCanvases.clear();
  }

  protocol.onAfterHeartbeatTick = (_friendNodeIds: string[]) => {
    flushDirtyCanvasUpdates();
  };

  /** compute and send a gossip digest to a peer that just came online.
   *  scans local canvas docs for shared canvases with updates and pending invites. */
  async function computeAndSendGossipDigest(peerNodeId: string): Promise<void> {
    pruneExpiredFriendRequestRelay(sDoc);

    const canvasUpdates: GossipDigestMessage["canvasUpdates"] = [];
    const pendingInvites: GossipDigestMessage["pendingInvites"] = [];
    const pendingKnocks: GossipDigestMessage["pendingKnocks"] = [];
    const profiles: GossipDigestMessage["profiles"] = [];
    const sharedCanvasIds: string[] = [];
    const pendingFriendRequests: NonNullable<GossipDigestMessage["pendingFriendRequests"]> = [];
    const friendRequestOutcomes: NonNullable<GossipDigestMessage["friendRequestOutcomes"]> = [];
    const nowIso = new Date().toISOString();

    // look up a cached profile snapshot for a node id from our own friends
    // list, so a relay holder who already knows a request's target can
    // hand over identity info without a separate query round-trip - this
    // is what lets profile info for a still-pending target "catch up" with
    // the original requester purely by riding along on the same relayed
    // request entry.
    const lookupKnownProfile = (nodeId: string) => {
      for (const friend of sDoc.current.friends ?? []) {
        const n = friend.nodeIds?.find((n: any) => n.nodeId === nodeId);
        if (n) return n;
      }
      return undefined;
    };

    // our own still-pending outbound requests — gossiped unconditionally to
    // every online friend so any mutual friend/hub can relay them onward
    // toward the target and/or hand back identity info they already know.
    for (const r of sDoc.current.outboundRequests ?? []) {
      if (r.status !== "pending") continue;
      if (r.expiresAt && r.expiresAt < nowIso) continue;
      const known = lookupKnownProfile(r.toNodeId);
      pendingFriendRequests.push({
        fromNodeId: localNodeId,
        fromUsername: sDoc.current.profile.username ?? "",
        fromBio: sDoc.current.profile.bio ?? "",
        fromAvatarDataUrl: sDoc.current.profile.avatarDataUrl ?? "",
        fromAccentColor: sDoc.current.profile.accentColor,
        toNodeId: r.toNodeId,
        toUsername: known?.username,
        toBio: known?.bio,
        toAvatarDataUrl: known?.avatarDataUrl,
        toAccentColor: known?.accentColor,
        requestedAt: r.sentAt ?? "",
        expiresAt: r.expiresAt || addDays(r.sentAt ?? nowIso, FRIEND_REQUEST_TTL_DAYS),
      });
    }

    // requests we're purely relaying on behalf of someone else — keep
    // re-gossiping them to every online friend until they expire. no
    // hop-count/bounded-relay-holder-set limiting beyond the existing
    // friends-only gate around this whole function (see onPeerBecameOnline).
    for (const r of sDoc.current.relayedFriendRequests ?? []) {
      if (r.expiresAt && r.expiresAt < nowIso) continue;
      const known = lookupKnownProfile(r.toNodeId);
      pendingFriendRequests.push({
        fromNodeId: r.fromNodeId,
        fromUsername: r.fromUsername,
        fromBio: r.fromBio,
        fromAvatarDataUrl: r.fromAvatarDataUrl,
        fromAccentColor: r.fromAccentColor,
        toNodeId: r.toNodeId,
        toUsername: known?.username,
        toBio: known?.bio,
        toAvatarDataUrl: known?.avatarDataUrl,
        toAccentColor: known?.accentColor,
        requestedAt: r.requestedAt,
        expiresAt: r.expiresAt,
      });
    }

    // outcomes (accept/reject) we resolved ourselves or are relaying onward
    // toward the original requester.
    for (const o of sDoc.current.relayedFriendRequestOutcomes ?? []) {
      if (o.expiresAt && o.expiresAt < nowIso) continue;
      friendRequestOutcomes.push({ ...o });
    }

    // our own profile-doc pointer (docs/hub-and-profile-plan.md section 6)
    // — sent directly here too (not just via profile-request/response) so
    // a friend who comes online learns about profile updates without
    // needing to separately re-request our profile.
    if (profileStore) {
      const updatedAt = profileStore.updatedAt();
      profiles.push({
        peerNodeId: localNodeId,
        profileDocId: profileStore.handle.documentId,
        updatedAt,
      });
    }

    // relay every OTHER friend's profile-doc pointer we already know about
    // (learned via an earlier direct profile-response or an earlier relay)
    // — this is what lets profile info reach a peer with no direct
    // connection to the profile's actual owner, same "gossip everything
    // relevant, let the receiver dedupe/ignore stale" pattern as
    // pendingInvites/pendingKnocks above.
    for (const friend of sDoc.current.friends ?? []) {
      for (const n of friend.nodeIds ?? []) {
        if (!n.profileDocId) continue;
        if (n.nodeId === peerNodeId) continue; // no point telling them about themselves
        profiles.push({
          peerNodeId: n.nodeId,
          profileDocId: n.profileDocId,
          updatedAt: n.profileUpdatedAt ?? "",
        });
      }
    }

    const narthexHandle = repo.handles[narthexDocId as any];
    const narthexDoc = narthexHandle?.doc();
    // note: canvas-update/invite/knock gathering below all depend on the
    // narthex doc being ready — but a profile-only digest (nothing to do
    // with canvases at all) shouldn't be discarded just because the
    // narthex doc happens to not be synced yet, so this is a guarded block
    // rather than an early `return`.
    if (narthexDoc?.widgets) {
      for (const [_cardId, card] of Object.entries(narthexDoc.widgets) as any[]) {
        if (card.type !== "canvas-card") continue;
      const canvasDocId = (card.props as any)?.canvasDocId;
      if (!canvasDocId) continue;

      try {
        const canvasHandle = repo.handles[canvasDocId as any];
        const canvasDoc = canvasHandle?.doc() as CanvasDocument | undefined;
        if (!canvasDoc) continue;

        // include deletion info in gossip for tombstoned canvases
        if ((canvasDoc as any).deleted) {
          const peerIsParticipant =
            !!canvasDoc.peers?.[peerNodeId] || !!canvasDoc.pendingInvites?.[peerNodeId];
          if (peerIsParticipant) {
            canvasUpdates.push({
              canvasDocId,
              lastModifiedAt: canvasDoc.lastModified ?? "",
              lastModifiedBy: canvasDoc.lastModifiedBy ?? "",
              deleted: true,
            });
          }
          continue; // skip normal gossip processing for deleted canvas
        }

        // only include in sharedCanvasIds if the peer is on this canvas
        // (in peers or pendingInvites) — don't leak canvas IDs to unrelated peers
        const peerIsParticipant =
          !!canvasDoc.peers?.[peerNodeId] || !!canvasDoc.pendingInvites?.[peerNodeId];
        if (peerIsParticipant) {
          sharedCanvasIds.push(canvasDocId);
        }

        // check for canvas updates: peer is on this canvas and has stale state
        const peerEntry = canvasDoc.peers?.[peerNodeId];
        if (peerEntry) {
          const peerLastSeen = peerEntry.lastSeenAt ?? "";
          if (canvasDoc.lastModified && canvasDoc.lastModified > peerLastSeen) {
            canvasUpdates.push({
              canvasDocId,
              lastModifiedAt: canvasDoc.lastModified,
              lastModifiedBy: canvasDoc.lastModifiedBy ?? "",
            });
          }
        }

        // check for pending invites targeting this peer
        const pendingInvite = canvasDoc.pendingInvites?.[peerNodeId];
        if (pendingInvite && !canvasDoc.peers?.[peerNodeId]) {
          pendingInvites.push({
            canvasDocId,
            canvasTitle: canvasDoc.title ?? "",
            canvasDescription: canvasDoc.description ?? "",
            canvasColor: canvasDoc.color ?? 0,
            canvasPreviewUrl: canvasDoc.previewUrl ?? "",
            invitedBy: pendingInvite.invitedBy,
            invitedByUsername: pendingInvite.invitedByUsername ?? "",
            role: pendingInvite.role,
            invitedAt: pendingInvite.invitedAt,
          });
        }

        // check for pending knocks this peer can see and potentially relay
        // onward. unlike pendingInvites (keyed by the invite's target),
        // pendingKnocks is keyed by the *requester*'s node id — so "is this
        // entry for peerNodeId" doesn't apply here. instead, gossip every
        // open knock on canvases the peer already fully participates in
        // (only full members/admins are in a position to act on or relay a
        // knock further).
        if (canvasDoc.peers?.[peerNodeId]) {
          for (const knock of Object.values(canvasDoc.pendingKnocks ?? {})) {
            if (knock.requesterNodeId === peerNodeId) continue;
            pendingKnocks.push({
              knockId: knock.knockId,
              canvasDocId,
              requesterNodeId: knock.requesterNodeId,
              requesterUsername: knock.requesterUsername,
              message: knock.message,
              knockedAt: knock.knockedAt,
            });
          }
        }
      } catch {
        // canvas doc not synced yet — skip
      }
      }
    }

    if (
      canvasUpdates.length === 0 &&
      pendingInvites.length === 0 &&
      pendingKnocks.length === 0 &&
      profiles.length === 0 &&
      sharedCanvasIds.length === 0 &&
      pendingFriendRequests.length === 0 &&
      friendRequestOutcomes.length === 0
    )
      return;

    const payload = {
      canvasUpdates,
      pendingInvites,
      pendingKnocks,
      ...(sharedCanvasIds.length > 0 ? { sharedCanvasIds } : {}),
      ...(profiles.length > 0 ? { profiles } : {}),
      ...(pendingFriendRequests.length > 0 ? { pendingFriendRequests } : {}),
      ...(friendRequestOutcomes.length > 0 ? { friendRequestOutcomes } : {}),
    };

    // skip re-sending a digest whose content is identical to the last one
    // this peer was sent - see `lastSentDigestSignature`'s doc comment for
    // why this matters now that a digest receipt also triggers an
    // immediate reply.
    const signature = JSON.stringify(payload);
    if (lastSentDigestSignature.get(peerNodeId) === signature) return;

    log.debug(
      TAG,
      "sending gossip digest to:",
      peerNodeId.slice(0, 16) + "...",
      "updates:",
      canvasUpdates.length,
      "invites:",
      pendingInvites.length,
      "knocks:",
      pendingKnocks.length,
      "profiles:",
      profiles.length,
      "canvases:",
      sharedCanvasIds.length,
      "friend-requests:",
      pendingFriendRequests.length,
      "friend-request-outcomes:",
      friendRequestOutcomes.length
    );

    await protocol.sendGossipDigest(peerNodeId, payload);
    lastSentDigestSignature.set(peerNodeId, signature);
  }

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

  // send a gossip digest when a friend peer transitions to online.
  // this fires on BOTH sides of the heartbeat handshake, making the exchange
  // bidirectional — each peer tells the other about canvas updates and pending invites.
  //
  // also: take this chance to retry anything that may have been lost when
  // the prior connection died (e.g. the browser-WASM iroh transport drops
  // outbound streams under nat conditions). edge cases handled here:
  //   1. pending outbound friend-request to this peer: resend (idempotent on
  //      receiver side because reciprocal auto-accept now dedupes)
  //   2. peer is in our friends list but we have no profile data yet: ask
  //      again so bio/avatar populate after the first reachable round-trip
  protocol.onPeerBecameOnline = (peerNodeId: string) => {
    const friends = sDoc.current.friends ?? [];
    const friendEntry = friends.find((f: any) =>
      f.nodeIds?.some((n: any) => n.nodeId === peerNodeId)
    );
    const isFriend = !!friendEntry;

    // hub relays aren't a person coming online — only chime for a friend's
    // own device, never a hub node coming back up.
    if (isFriend && !friendEntry?.isHub && sDoc.current.soundEffectsFriendsOnlineEnabled !== false) {
      playFriendOnlineSound();
    }

    // (1) retry pending outbound friend-request to this peer
    const outbound = sDoc.current.outboundRequests ?? [];
    const stillPending = outbound.find(
      (r: any) => r.toNodeId === peerNodeId && r.status === "pending"
    );
    if (stillPending) {
      log.debug(
        TAG,
        "retrying pending outbound friend-request to:",
        peerNodeId.slice(0, 16) + "..."
      );
      protocol.sendFriendRequest(peerNodeId).catch((err) => {
        log.warn(TAG, "retry sendFriendRequest failed for", peerNodeId.slice(0, 16) + "...", err);
      });
    }

    // (2) retry profile-request if friend's nodeId entry has no display data
    if (isFriend) {
      const node = friendEntry.nodeIds?.find((n: any) => n.nodeId === peerNodeId);
      const hasProfile = !!(node?.username || node?.bio || node?.avatarDataUrl);
      if (!hasProfile) {
        log.debug(TAG, "retrying profile-request to:", peerNodeId.slice(0, 16) + "...");
        protocol.requestProfile(peerNodeId).catch((err) => {
          log.warn(TAG, "retry requestProfile failed for", peerNodeId.slice(0, 16) + "...", err);
        });
      }
    }

    // (3) same idea for a pending (inbound) relationship — the request
    // itself already carries identity info, but a first request received
    // while we're offline may predate that, so cover the gap. allowed by
    // the hasPendingRelationship gate on the peer's side even though we're
    // not friends yet.
    const pendingEntry = (sDoc.current.pendingRequests ?? []).find(
      (r: any) => r.fromNodeId === peerNodeId
    );
    if (pendingEntry && !pendingEntry.fromBio && !pendingEntry.fromAvatarDataUrl) {
      log.debug(TAG, "retrying profile-request to pending peer:", peerNodeId.slice(0, 16) + "...");
      protocol.requestProfile(peerNodeId).catch((err) => {
        log.warn(
          TAG,
          "retry requestProfile (pending) failed for",
          peerNodeId.slice(0, 16) + "...",
          err
        );
      });
    }

    // (4) retry any undelivered canvas-knock (access request) targeting
    // this peer as the canvas owner — see `requestCanvasAccess()`
    // (boot.ts) for where these are written into the messagez doc's
    // `accessRequests` outbox. deliberately checked even when
    // `!isFriend` — a knock is exactly the case where the requester and
    // the owner aren't friends yet.
    const accessRequests = (messagezHandle?.doc()?.accessRequests ?? []) as any[];
    for (const req of accessRequests) {
      if (req.delivered) continue;
      if (req.status === "cancelled") continue;
      if (req.ownerNodeId !== peerNodeId) continue;
      log.debug(
        TAG,
        "retrying pending canvas-knock to:",
        peerNodeId.slice(0, 16) + "...",
        "canvas:",
        req.canvasDocId.slice(0, 16) + "..."
      );
      protocol
        .sendCanvasKnock(peerNodeId, {
          knockId: req.knockId,
          canvasDocId: req.canvasDocId,
          requesterNodeId: localNodeId,
          requesterUsername: protocol.getLocalUsername() ?? "",
          message: "",
        })
        .catch((err) => {
          log.warn(TAG, "retry sendCanvasKnock failed for", peerNodeId.slice(0, 16) + "...", err);
        });
    }

    if (!isFriend) return;

    computeAndSendGossipDigest(peerNodeId).catch((err) => {
      log.warn(TAG, "gossip digest failed for:", peerNodeId.slice(0, 16) + "...", err);
    });
  };

  // handle incoming canvas update notifications
  protocol.onCanvasUpdate = (msg, _fromNodeId) => {
    // filter out our own updates (we already see them locally)
    if (msg.modifiedByNodeId === localNodeId) return;

    // check if we're currently viewing this canvas — if so, suppress
    const currentHash = window.location.hash.replace(/^#/, "");
    if (currentHash === msg.canvasDocId) return;

    // find the canvas card in the narthex and mark hasUpdates
    try {
      const narthexHandle = repo.handles[narthexDocId as any];
      const narthexDoc = narthexHandle?.doc();
      if (!narthexDoc?.widgets) return;

      for (const [_cardId, card] of Object.entries(narthexDoc.widgets) as any[]) {
        if (card?.props?.canvasDocId === msg.canvasDocId && card.docId) {
          // update the per-widget doc (where the canvas-card reads hasUpdates from)
          const cardHandle = repo.handles[card.docId as any];
          if (cardHandle) {
            cardHandle.change((draft: any) => {
              draft.hasUpdates = true;
              draft.lastKnownModifiedAt = msg.lastModifiedAt;
              draft.lastModifiedBy = msg.modifiedByNodeId;
            });
          }
          break;
        }
      }
    } catch (err) {
      log.warn(TAG, "failed to mark canvas update:", err);
    }
  };

  // handle incoming canvas-deleted notifications
  protocol.onCanvasDeleted = (msg, fromNodeId) => {
    log.debug(
      TAG,
      "received canvas-deleted from:",
      fromNodeId.slice(0, 16) + "...",
      "canvas:",
      msg.canvasDocId.slice(0, 16) + "...",
      "mode:",
      msg.deleteMode
    );

    // write deletion notification to messagez doc
    if (messagezHandle) {
      messagezHandle.change((draft: any) => {
        if (!draft.deletions) draft.deletions = [];

        // dedup by canvasDocId
        const existing = (draft.deletions as any[]).some(
          (d: any) => d.canvasDocId === msg.canvasDocId
        );
        if (existing) {
          log.debug(TAG, "duplicate deletion notification — skipping");
          return;
        }

        draft.deletions.push({
          id: crypto.randomUUID(),
          canvasDocId: msg.canvasDocId,
          canvasTitle: msg.canvasTitle ?? "",
          canvasColor: 0,
          deletedBy: msg.deletedBy,
          deletedByUsername: msg.deletedByUsername ?? "",
          deleteMode: msg.deleteMode ?? "soft",
          deletedAt: msg.deletedAt ?? new Date().toISOString(),
          status: "unread",
        });

        log.debug(TAG, "wrote deletion notification to inbox — total:", draft.deletions.length);
      });
    }

    // sync deletion state to the canvas card doc so it reflects immediately
    // (the automerge sync will eventually catch up, but the friendz message
    // arrives faster than doc sync in most cases)
    try {
      const narthexHandle = repo.handles[narthexDocId as any];
      const narthexDoc = narthexHandle?.doc();
      if (narthexDoc?.widgets) {
        for (const [_cardId, card] of Object.entries(narthexDoc.widgets) as any[]) {
          if (card?.type === "canvas-card" && card.docId) {
            const cardHandle = repo.handles[card.docId as any];
            const cardDoc = cardHandle?.doc() as Record<string, unknown> | undefined;
            if (cardDoc?.canvasDocId === msg.canvasDocId) {
              cardHandle.change((draft: any) => {
                draft.isDeleted = true;
                draft.deletedAt = msg.deletedAt ?? "";
                draft.deletedBy = msg.deletedBy ?? "";
                draft.deleteMode = msg.deleteMode ?? "soft";
              });
              log.debug(
                TAG,
                "synced deletion state to canvas card:",
                msg.canvasDocId.slice(0, 16) + "..."
              );
              break;
            }
          }
        }
      }
    } catch (err) {
      log.warn(TAG, "failed to sync card metadata after deletion:", err);
    }
  };

  // handle incoming gossip digests from peers that just came online
  protocol.onGossipDigest = (msg, fromNodeId) => {
    // defensive: normalize every array field up front. a digest
    // constructed by a peer running mismatched code (e.g. reliquary's
    // hub-constructed GossipDigest messages omitted `pendingKnocks`
    // entirely before that field was added to the Rust wire struct) must
    // degrade to "nothing to do for that field", not throw and abort
    // processing of the OTHER fields in the same digest.
    if (!Array.isArray(msg.canvasUpdates)) msg.canvasUpdates = [];
    if (!Array.isArray(msg.pendingInvites)) msg.pendingInvites = [];
    if (!Array.isArray(msg.pendingKnocks)) msg.pendingKnocks = [];
    if (!Array.isArray(msg.profiles)) msg.profiles = [];
    if (!Array.isArray(msg.pendingFriendRequests)) msg.pendingFriendRequests = [];
    if (!Array.isArray(msg.friendRequestOutcomes)) msg.friendRequestOutcomes = [];

    // process canvas update notifications
    for (const update of msg.canvasUpdates) {
      // skip our own edits
      if (update.lastModifiedBy === localNodeId) continue;

      // skip if currently viewing this canvas
      const currentHash = window.location.hash.replace(/^#/, "");
      if (currentHash === update.canvasDocId) continue;

      // check if this is a deletion notification via gossip
      if (update.deleted) {
        log.debug(TAG, "gossip: canvas deleted:", update.canvasDocId.slice(0, 16) + "...");

        // write deletion notification to messagez (dedup)
        if (messagezHandle) {
          messagezHandle.change((draft: any) => {
            if (!draft.deletions) draft.deletions = [];
            const existing = (draft.deletions as any[]).some(
              (d: any) => d.canvasDocId === update.canvasDocId
            );
            if (existing) return;

            draft.deletions.push({
              id: crypto.randomUUID(),
              canvasDocId: update.canvasDocId,
              canvasTitle: "",
              canvasColor: 0,
              deletedBy: update.lastModifiedBy,
              deletedByUsername: "",
              deleteMode: "soft",
              deletedAt: update.lastModifiedAt,
              status: "unread",
            });
          });
        }

        // sync deletion state to canvas card
        try {
          const narthexHandle = repo.handles[narthexDocId as any];
          const narthexDoc = narthexHandle?.doc();
          if (narthexDoc?.widgets) {
            for (const [_cardId, card] of Object.entries(narthexDoc.widgets) as any[]) {
              if (card?.props?.canvasDocId === update.canvasDocId && card.docId) {
                const cardHandle = repo.handles[card.docId as any];
                if (cardHandle) {
                  cardHandle.change((draft: any) => {
                    draft.isDeleted = true;
                    draft.deletedAt = update.lastModifiedAt ?? "";
                    draft.deletedBy = update.lastModifiedBy ?? "";
                    draft.deleteMode = "soft";
                  });
                }
                break;
              }
            }
          }
        } catch {
          // best effort
        }

        continue; // skip normal hasUpdates processing
      }

      // find the narthex card and mark hasUpdates
      try {
        const narthexHandle = repo.handles[narthexDocId as any];
        const narthexDoc = narthexHandle?.doc();
        if (!narthexDoc?.widgets) continue;

        for (const [_cardId, card] of Object.entries(narthexDoc.widgets) as any[]) {
          if (card?.props?.canvasDocId === update.canvasDocId && card.docId) {
            const cardHandle = repo.handles[card.docId as any];
            if (cardHandle) {
              cardHandle.change((draft: any) => {
                draft.hasUpdates = true;
                draft.lastKnownModifiedAt = update.lastModifiedAt;
                draft.lastModifiedBy = update.lastModifiedBy;
              });
            }
            break;
          }
        }
      } catch {
        // best effort
      }
    }

    // process pending invite notifications
    for (const invite of msg.pendingInvites) {
      if (!messagezHandle) continue;

      // write to inbox (same logic as onCanvasInvite but from digest data)
      messagezHandle.change((draft: any) => {
        if (!draft.invites) draft.invites = [];

        const currentInbox = (draft.invites ?? []) as any[];
        const alreadyHave = currentInbox.some(
          (inv: any) =>
            inv.canvasDocId === invite.canvasDocId && inv.fromNodeId === invite.invitedBy
        );
        if (alreadyHave) return;

        draft.invites.push({
          id: crypto.randomUUID(),
          canvasDocId: invite.canvasDocId,
          canvasTitle: invite.canvasTitle ?? "",
          canvasDescription: invite.canvasDescription ?? "",
          canvasColor: typeof invite.canvasColor === "number" ? invite.canvasColor : 0,
          canvasPreviewUrl: invite.canvasPreviewUrl ?? "",
          fromNodeId: invite.invitedBy,
          fromUsername: invite.invitedByUsername ?? "unknown",
          relayedBy: fromNodeId,
          role: invite.role,
          receivedAt: new Date().toISOString(),
          status: "pending" as const,
        });

        log.debug(
          TAG,
          "gossip digest: wrote invite to inbox for canvas:",
          invite.canvasDocId.slice(0, 16) + "..."
        );
      });
    }

    // process pending knock notifications — merges directly into the
    // referenced canvas doc's own `pendingKnocks` map (canvas-doc state
    // every admin needs a synced copy of), not a messagez inbox record like
    // pendingInvites above. best-effort per canvas: silently skipped if we
    // don't hold that canvas doc at all.
    mergeGossipDigestKnocks(repo, msg, fromNodeId).catch((err) => {
      log.warn(TAG, "failed to merge gossip-relayed knocks:", err);
    });

    // process relayed profile-doc pointers (docs/hub-and-profile-plan.md
    // section 6) — merges into the social doc's matching friend nodeIds
    // and best-effort syncs the actual doc content.
    mergeGossipDigestProfiles(repo, sDoc, msg, fromNodeId).catch((err) => {
      log.warn(TAG, "failed to merge gossip-relayed profiles:", err);
    });

    // process relayed friend requests. three cases per entry:
    //   1. toNodeId is us: someone we've never directly connected to sent
    //      us a friend request via a mutual friend/hub - materialize it the
    //      same way a direct friend-request message would.
    //   2. fromNodeId is us: this is our OWN outstanding request looping
    //      back to us, possibly now carrying identity info about the target
    //      that a relay holder already knew - fold it into our outbound
    //      request entry.
    //   3. neither: we're just a relay hop - hold onto it and keep
    //      re-gossiping it to every online friend until it expires.
    for (const entry of msg.pendingFriendRequests) {
      if (entry.toNodeId === localNodeId) {
        applyIncomingFriendRequest(
          { protocol, sDoc, profileStore },
          entry.fromNodeId,
          {
            fromUsername: entry.fromUsername,
            bio: entry.fromBio,
            avatarDataUrl: entry.fromAvatarDataUrl,
            accentColor: entry.fromAccentColor,
            expiresAt: entry.expiresAt,
          },
          fromNodeId
        );
        continue;
      }

      if (entry.fromNodeId === localNodeId) {
        applyRelayedOutboundRequestUpdate(sDoc, entry.toNodeId, {
          toUsername: entry.toUsername,
          toBio: entry.toBio,
          toAvatarDataUrl: entry.toAvatarDataUrl,
          toAccentColor: entry.toAccentColor,
        });
        continue;
      }

      sDoc.change((draft: any) => {
        if (!draft.relayedFriendRequests) draft.relayedFriendRequests = [];
        const idx = draft.relayedFriendRequests.findIndex(
          (r: any) => r.fromNodeId === entry.fromNodeId && r.toNodeId === entry.toNodeId
        );
        const relayEntry = {
          fromNodeId: entry.fromNodeId,
          fromUsername: entry.fromUsername,
          fromBio: entry.fromBio ?? "",
          fromAvatarDataUrl: entry.fromAvatarDataUrl ?? "",
          ...(entry.fromAccentColor !== undefined ? { fromAccentColor: entry.fromAccentColor } : {}),
          toNodeId: entry.toNodeId,
          requestedAt: entry.requestedAt,
          expiresAt: entry.expiresAt,
        };
        if (idx === -1) {
          draft.relayedFriendRequests.push(relayEntry);
        } else {
          draft.relayedFriendRequests[idx] = relayEntry;
        }
      });
    }

    // process relayed friend-request outcomes (accept/reject). same three
    // cases: fromNodeId is us (this is the outcome of our own request -
    // resolve it and materialize the new friend on "accepted"), otherwise
    // hold and keep relaying toward the original requester.
    for (const outcome of msg.friendRequestOutcomes) {
      if (outcome.fromNodeId === localNodeId) {
        let alreadyResolved = false;
        sDoc.change((draft: any) => {
          const req = (draft.outboundRequests ?? []).find(
            (r: any) => r.toNodeId === outcome.resolverNodeId
          );
          if (req) {
            alreadyResolved = req.status !== "pending";
            req.status = outcome.outcome;
            if (outcome.resolverUsername) req.toUsername = outcome.resolverUsername;
            if (outcome.resolverBio !== undefined) req.toBio = outcome.resolverBio;
            if (outcome.resolverAvatarDataUrl !== undefined) {
              req.toAvatarDataUrl = outcome.resolverAvatarDataUrl;
            }
            if (outcome.resolverAccentColor !== undefined) {
              req.toAccentColor = outcome.resolverAccentColor;
            }
          }
          if (outcome.outcome === "accepted") {
            if (!draft.friends) draft.friends = [];
            const exists = draft.friends.some((f: any) =>
              f.nodeIds?.some((n: any) => n.nodeId === outcome.resolverNodeId)
            );
            if (!exists) {
              draft.friends.push({
                id: crypto.randomUUID(),
                alias: "",
                username: outcome.resolverUsername ?? "",
                group: "",
                nodeIds: [
                  {
                    nodeId: outcome.resolverNodeId,
                    addedAt: new Date().toISOString(),
                    lastSeenAt: "",
                    username: outcome.resolverUsername ?? "",
                    bio: outcome.resolverBio ?? "",
                    avatarDataUrl: outcome.resolverAvatarDataUrl ?? "",
                    profileDocId: "",
                    profileUpdatedAt: "",
                  },
                ],
                createdAt: new Date().toISOString(),
                isHub: false,
              });
            }
          }
        });
        if (outcome.outcome === "accepted" && !alreadyResolved) {
          profileStore?.grantViewerRole(outcome.resolverNodeId);
          protocol.requestProfile(outcome.resolverNodeId).catch(() => {});
        }
        continue;
      }

      sDoc.change((draft: any) => {
        if (!draft.relayedFriendRequestOutcomes) draft.relayedFriendRequestOutcomes = [];
        const idx = draft.relayedFriendRequestOutcomes.findIndex(
          (o: any) =>
            o.fromNodeId === outcome.fromNodeId && o.resolverNodeId === outcome.resolverNodeId
        );
        const outcomeEntry = {
          fromNodeId: outcome.fromNodeId,
          resolverNodeId: outcome.resolverNodeId,
          outcome: outcome.outcome,
          resolverUsername: outcome.resolverUsername ?? "",
          resolverBio: outcome.resolverBio ?? "",
          resolverAvatarDataUrl: outcome.resolverAvatarDataUrl ?? "",
          ...(outcome.resolverAccentColor !== undefined
            ? { resolverAccentColor: outcome.resolverAccentColor }
            : {}),
          resolvedAt: outcome.resolvedAt,
          expiresAt: outcome.expiresAt,
        };
        if (idx === -1) {
          draft.relayedFriendRequestOutcomes.push(outcomeEntry);
        } else {
          draft.relayedFriendRequestOutcomes[idx] = outcomeEntry;
        }
      });
    }

    // hand our own current digest straight back to whoever just gossiped
    // to us, rather than waiting for the next online-transition/heartbeat
    // to happen to fire in that direction - this is what actually lets
    // newly-learned info (e.g. profile identity for a still-pending friend
    // request, enriched by this exact peer's own friends list) reach the
    // original requester within one round trip. `computeAndSendGossipDigest`
    // itself is a no-op if nothing has changed since the last digest sent
    // to this peer, which is what keeps this from becoming an unbounded
    // reply-to-a-reply loop.
    const isFriendPeer = (sDoc.current.friends ?? []).some((f: any) =>
      f.nodeIds?.some((n: any) => n.nodeId === fromNodeId)
    );
    if (isFriendPeer) {
      computeAndSendGossipDigest(fromNodeId).catch((err) => {
        log.warn(TAG, "reply gossip digest failed for:", fromNodeId.slice(0, 16) + "...", err);
      });
    }
  };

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

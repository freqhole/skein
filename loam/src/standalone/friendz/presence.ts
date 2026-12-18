// peer-came-online retries (friend request, profile, knock) and digest trigger; a leaf module.

import { log } from "@freqhole/reliquary/utils";
import type { FriendzProtocol } from "../../p2p/friends-protocol";
import { playFriendOnlineSound } from "../../sfx";
import type { MessagezDocLike } from "../../storage/local-kv-doc";
import type { SocialDoc } from "../../../widgets/narthex/social/types";
import { TAG } from "./shared";

export interface PeerOnlineHandlerDeps {
  protocol: FriendzProtocol;
  sDoc: SocialDoc;
  localNodeId: string;
  messagezHandle: MessagezDocLike | null;
  computeAndSendGossipDigest: (peerNodeId: string) => Promise<void>;
}

export function wirePeerOnlineHandler(deps: PeerOnlineHandlerDeps): void {
  const { protocol, sDoc, localNodeId, messagezHandle, computeAndSendGossipDigest } = deps;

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
}

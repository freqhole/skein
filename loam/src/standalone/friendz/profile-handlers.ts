// profile response, heartbeat and identity update handlers; a leaf module.

import { log } from "@freqhole/reliquary/utils";
import type { FriendzProtocol } from "../../p2p/friends-protocol";
import type { MessagezDocLike } from "../../storage/local-kv-doc";
import type { SocialDoc } from "../../../widgets/narthex/social/types";
import { TAG } from "./shared";

export interface ProfileHandlersDeps {
  protocol: FriendzProtocol;
  sDoc: SocialDoc;
  messagezHandle: MessagezDocLike | null;
}

export function wireProfileHandlers(deps: ProfileHandlersDeps): void {
  const { protocol, sDoc, messagezHandle } = deps;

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
}

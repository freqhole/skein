// friend request handling (incoming, relayed outbound updates, relay expiry); a leaf module.

import { log } from "@freqhole/reliquary/utils";
import type { ProfileStore } from "../../canvas/profile-doc";
import type { FriendzProtocol } from "../../p2p/friends-protocol";
import { playFriendRequestSound } from "../../sfx";
import type { SocialDoc } from "../../../widgets/narthex/social/types";
import { FRIEND_REQUEST_TTL_DAYS, TAG, addDays } from "./shared";

/**
 * flip any of the local user's own outbound friend requests that have
 * passed their 60-day relay deadline to "expired" (stopping them from
 * being gathered into further gossip digests), and drop any relay-only
 * entries (requests/outcomes held purely on behalf of someone else) past
 * their deadline - there's no reason to keep re-gossiping something no one
 * still cares about.
 */
export function pruneExpiredFriendRequestRelay(sDoc: SocialDoc): void {
  const nowIso = new Date().toISOString();
  const hasExpiredOutbound = (sDoc.current.outboundRequests ?? []).some(
    (r: any) => r.status === "pending" && r.expiresAt && r.expiresAt < nowIso
  );
  const hasExpiredRelay = (sDoc.current.relayedFriendRequests ?? []).some(
    (r: any) => r.expiresAt && r.expiresAt < nowIso
  );
  const hasExpiredOutcome = (sDoc.current.relayedFriendRequestOutcomes ?? []).some(
    (o: any) => o.expiresAt && o.expiresAt < nowIso
  );
  if (!hasExpiredOutbound && !hasExpiredRelay && !hasExpiredOutcome) return;

  sDoc.change((draft: any) => {
    for (const r of draft.outboundRequests ?? []) {
      if (r.status === "pending" && r.expiresAt && r.expiresAt < nowIso) {
        r.status = "expired";
      }
    }
    if (draft.relayedFriendRequests) {
      draft.relayedFriendRequests = draft.relayedFriendRequests.filter(
        (r: any) => !r.expiresAt || r.expiresAt >= nowIso
      );
    }
    if (draft.relayedFriendRequestOutcomes) {
      draft.relayedFriendRequestOutcomes = draft.relayedFriendRequestOutcomes.filter(
        (o: any) => !o.expiresAt || o.expiresAt >= nowIso
      );
    }
  });
}
// ---------------------------------------------------------------------------
// friend-request / friend-accept handling
//
// exported as a standalone function (rather than inlined into
// `initFriendzWiring()` above, mirroring how `wireKnockHandlers` below is
// factored out) so the friend-entry-recording logic — including the sticky
// hub-flag merge (docs/hub-and-profile-plan.md section 3.3) — can be
// exercised directly in tests without the full narthex/social/messagez setup
// `initFriendzWiring()` requires.
// ---------------------------------------------------------------------------
export interface FriendHandlersDeps {
  protocol: FriendzProtocol;
  sDoc: SocialDoc;
  /**
   * granted viewer access on our own profile doc whenever a friendship is
   * confirmed from this side (either by receiving an accept, or by
   * auto-accepting a reciprocal request) — optional so existing unit tests
   * that don't care about profile-doc sync can omit it.
   */
  profileStore?: ProfileStore;
  /**
   * fired at the end of `onFriendAccept` with the accepting peer's node id.
   * optional — used by boot.ts to detect a "hub ack" for a pending
   * canvas access-request (a friend-accept from a nodeId listed in that
   * request's `hubNodeIds` — see `requestCanvasAccess()`'s doc comment).
   * `wireFriendHandlers()` is safe to re-invoke with this set after
   * `initFriendzWiring()` already wired it once without it, mirroring
   * `wireKnockHandlers()`'s "re-register with live-attribution callbacks"
   * pattern below.
   */
  onFriendAccepted?: (fromNodeId: string) => void;
}

/**
 * a friend request's identity snapshot - the fields a `friend-request`
 * message and a relayed `pendingFriendRequests` gossip-digest entry have in
 * common. both `wireFriendHandlers`'s direct `onFriendRequest` handler and
 * `onGossipDigest`'s relay-materialization branch funnel through
 * {@link applyIncomingFriendRequest} with this shape, so the dedupe/
 * reciprocal-auto-accept/friend-materialization logic only lives once.
 */
export interface IncomingFriendRequestInfo {
  fromUsername?: string;
  bio?: string;
  avatarDataUrl?: string;
  accentColor?: number;
  isHub?: boolean;
  /** absolute cutoff carried onto the resulting `pendingRequests` entry -
   *  used only to seed a later `relayedFriendRequestOutcomes` entry if/when
   *  the local user resolves this request while the requester is offline.
   *  falls back to `receivedAt + 60 days` when omitted (a directly-received
   *  request has no prior digest to carry an expiry from). */
  expiresAt?: string;
}

/**
 * apply an incoming friend request (received directly over the wire, or
 * materialized from a gossip digest's `pendingFriendRequests` entry) to the
 * social doc: dedupe/refresh the `pendingRequests` entry, auto-accept if
 * reciprocal (already a friend, or we have a matching pending outbound
 * request), and materialize the friend entry + grant profile-doc access
 * when auto-accepting. `relayedBy` is the mutual friend/hub that forwarded
 * this request to us - omitted ("") for a request the requester sent us
 * directly.
 */
export function applyIncomingFriendRequest(
  deps: FriendHandlersDeps,
  fromNodeId: string,
  msg: IncomingFriendRequestInfo,
  relayedBy = ""
): void {
  const { protocol, sDoc, profileStore } = deps;

  const friends = sDoc.current.friends ?? [];
  const isAlreadyFriend = friends.some((f: any) =>
    f.nodeIds?.some((n: any) => n.nodeId === fromNodeId)
  );
  const outbound = sDoc.current.outboundRequests ?? [];
  const hasPendingOutbound = outbound.some(
    (r: any) => r.toNodeId === fromNodeId && r.status === "pending"
  );
  const reciprocal = isAlreadyFriend || hasPendingOutbound;
  const expiresAt = msg.expiresAt || addDays(new Date().toISOString(), FRIEND_REQUEST_TTL_DAYS);

  let didAdd = false;
  sDoc.change((draft: any) => {
    if (!draft.pendingRequests) draft.pendingRequests = [];
    const idx = draft.pendingRequests.findIndex((r: any) => r.fromNodeId === fromNodeId);
    if (idx === -1) {
      draft.pendingRequests.push({
        fromNodeId,
        fromUsername: msg.fromUsername ?? "unknown",
        fromBio: msg.bio ?? "",
        fromAvatarDataUrl: msg.avatarDataUrl ?? "",
        ...(msg.accentColor !== undefined ? { fromAccentColor: msg.accentColor } : {}),
        receivedAt: new Date().toISOString(),
        status: reciprocal ? "accepted" : "pending",
        relayedBy,
        expiresAt,
      });
      didAdd = true;
    } else {
      // a resend of an already-pending request (e.g. the sender edited
      // their profile) — refresh identity fields on the existing entry
      // in place instead of creating a duplicate, and re-render reflects
      // the update automatically via the doc-change subscription.
      const existing = draft.pendingRequests[idx];
      existing.fromUsername = msg.fromUsername ?? existing.fromUsername;
      if (msg.bio !== undefined) existing.fromBio = msg.bio;
      if (msg.avatarDataUrl !== undefined) existing.fromAvatarDataUrl = msg.avatarDataUrl;
      if (msg.accentColor !== undefined) existing.fromAccentColor = msg.accentColor;
      if (!existing.relayedBy && relayedBy) existing.relayedBy = relayedBy;
      existing.expiresAt = expiresAt;
      if (reciprocal && existing.status === "pending") {
        existing.status = "accepted";
      }
    }
    // mirror status on outbound request if present
    if (reciprocal && draft.outboundRequests) {
      for (const r of draft.outboundRequests) {
        if (r.toNodeId === fromNodeId && r.status === "pending") {
          r.status = "accepted";
        }
      }
    }
    // sticky hub flag (section 3.3): a duplicate/retried request from an
    // already-known friend can still be the first message that reveals
    // they're a hub — update it in place. never reset to false/undefined
    // on a later message that simply omits the flag.
    if (msg.isHub === true) {
      const existing = draft.friends?.find((f: any) =>
        f.nodeIds?.some((n: any) => n.nodeId === fromNodeId)
      );
      if (existing && existing.isHub !== true) existing.isHub = true;
    }
  });
  const pendingCount = (sDoc.current.pendingRequests ?? []).filter(
    (r: any) => r.status === "pending"
  ).length;
  log.debug(
    TAG,
    `onFriendRequest from ${fromNodeId.slice(0, 16)}... didAdd=${didAdd} reciprocal=${reciprocal} pending-count=${pendingCount}`
  );

  if (didAdd && sDoc.current.soundEffectsMessagesEnabled !== false) {
    playFriendRequestSound();
  }

  if (reciprocal) {
    // auto-accept: tell the peer we accept and add them to friends if needed
    protocol.sendFriendAccept(fromNodeId).catch((err) => {
      log.warn(TAG, "auto-accept friend-request failed for", fromNodeId.slice(0, 16) + "...", err);
    });
    if (!isAlreadyFriend) {
      sDoc.change((draft: any) => {
        if (!draft.friends) draft.friends = [];
        draft.friends.push({
          id: crypto.randomUUID(),
          alias: "",
          username: msg.fromUsername ?? "",
          group: "default",
          nodeIds: [
            {
              nodeId: fromNodeId,
              addedAt: new Date().toISOString(),
              lastSeenAt: new Date().toISOString(),
              username: msg.fromUsername ?? "",
              bio: "",
              avatarDataUrl: "",
            },
          ],
          createdAt: new Date().toISOString(),
          isHub: msg.isHub === true,
        });
      });
    }
    // friendship is now mutually confirmed on this side too (we just sent
    // our own accept back) — grant them access to our profile doc. this
    // is the ONLY place `grantViewerRole` gets called for this direction
    // of friend-establishment; without it, a profile doc's `.acl` never
    // gains an entry and (under canvas-scoped-share-policy.ts's rule 1,
    // which profile docs share) can never sync to anyone, ever — a real
    // regression confirmed 2026-07-03 ("can't get 'manage hub' after
    // adding as friend": that panel needs the hub's own profile doc).
    profileStore?.grantViewerRole(fromNodeId);
  }
}

/**
 * identity info a `pendingFriendRequests` gossip-digest entry carries about
 * the TARGET of our own outstanding outbound request (`toUsername`/
 * `toBio`/`toAvatarDataUrl`/`toAccentColor`), learned by whichever relay
 * holder already knows that target.
 */
export interface RelayedOutboundRequestInfo {
  toUsername?: string;
  toBio?: string;
  toAvatarDataUrl?: string;
  toAccentColor?: number;
}

/**
 * fold newly-learned identity info about our own outbound friend request's
 * target (relayed back to us via a mutual friend/hub's gossip digest) into
 * the `outboundRequests` entry, and - if a `friends` entry already exists
 * for that target - into that entry's matching nodeIds fields too. the
 * "add friend" flow creates a `friends` entry immediately, before the
 * target has accepted, and the friends-list UI (friends-tab.ts) reads
 * `friend.username`/nodeIds for display, not `outboundRequests` - without
 * this second half, a relayed profile for a still-pending target would
 * update the outbound-requests inbox but never become visible in the
 * friends list itself. same field-by-field update `onProfileResponse`
 * uses for a direct response, above.
 *
 * exported (not just inlined into `onGossipDigest`) so it can be exercised
 * directly in tests, same pattern as `mergeGossipDigestProfiles`.
 */
export function applyRelayedOutboundRequestUpdate(
  sDoc: SocialDoc,
  toNodeId: string,
  info: RelayedOutboundRequestInfo
): void {
  if (
    !info.toUsername &&
    info.toBio === undefined &&
    info.toAvatarDataUrl === undefined &&
    info.toAccentColor === undefined
  ) {
    return; // nothing new learned about the target yet
  }

  sDoc.change((draft: any) => {
    const req = (draft.outboundRequests ?? []).find((r: any) => r.toNodeId === toNodeId);
    if (req) {
      if (info.toUsername) req.toUsername = info.toUsername;
      if (info.toBio !== undefined) req.toBio = info.toBio;
      if (info.toAvatarDataUrl !== undefined) req.toAvatarDataUrl = info.toAvatarDataUrl;
      if (info.toAccentColor !== undefined) req.toAccentColor = info.toAccentColor;
    }

    for (const friend of draft.friends ?? []) {
      if (!friend.nodeIds) continue;
      let matched = false;
      for (const n of friend.nodeIds) {
        if (n.nodeId !== toNodeId) continue;
        matched = true;
        if (info.toUsername) n.username = info.toUsername;
        if (info.toBio !== undefined) n.bio = info.toBio;
        if (info.toAvatarDataUrl !== undefined) n.avatarDataUrl = info.toAvatarDataUrl;
        if (info.toAccentColor !== undefined) n.accentColor = info.toAccentColor;
      }
      if (matched && info.toUsername) {
        friend.username = info.toUsername;
      }
    }
  });
}

/**
 * wire the `friend-request`/`friend-accept` message handlers onto `protocol`.
 */
export function wireFriendHandlers(deps: FriendHandlersDeps): void {
  const { protocol, sDoc, profileStore } = deps;
  // incoming friend request -> write to social doc.
  // edge cases handled here:
  //   1. duplicate request from same peer: skip the push
  //   2. sender is already in our friends list (reciprocal add): auto-accept
  //   3. we have a still-pending outbound request to this peer: auto-accept
  //      (their request races our request — both sides add each other)
  protocol.onFriendRequest = (msg, fromNodeId) => {
    applyIncomingFriendRequest(deps, fromNodeId, msg);
  };


  // incoming friend accept -> add to friends list
  protocol.onFriendAccept = (msg, fromNodeId) => {
    sDoc.change((draft: any) => {
      if (!draft.friends) draft.friends = [];

      // find existing friend entry by node ID
      const existingFriend = draft.friends.find((f: any) =>
        f.nodeIds?.some((n: any) => n.nodeId === fromNodeId)
      );
      if (!existingFriend) {
        draft.friends.push({
          id: crypto.randomUUID(),
          alias: "",
          username: msg.fromUsername ?? "",
          group: "default",
          nodeIds: [
            {
              nodeId: fromNodeId,
              addedAt: new Date().toISOString(),
              lastSeenAt: new Date().toISOString(),
              username: msg.fromUsername ?? "",
              bio: "",
              avatarDataUrl: "",
            },
          ],
          createdAt: new Date().toISOString(),
          isHub: msg.isHub === true,
        });
      } else {
        // friend entry was pre-created (e.g. by the add-friend UI) with
        // empty username — backfill from the accept message.
        // alias is intentionally left alone (user-controlled local label).
        const acceptName = msg.fromUsername ?? "";
        if (acceptName) {
          if (!existingFriend.username) existingFriend.username = acceptName;
          // also update the matching node-level username
          for (const n of existingFriend.nodeIds ?? []) {
            if (n.nodeId === fromNodeId && !n.username) {
              n.username = acceptName;
            }
          }
        }
        // sticky hub flag (section 3.3): once true, never unset by a later
        // message that omits the flag — only ever flips false -> true here.
        if (msg.isHub === true && existingFriend.isHub !== true) {
          existingFriend.isHub = true;
        }
      }

      // update pending request status
      if (draft.pendingRequests) {
        for (const req of draft.pendingRequests) {
          if (req.fromNodeId === fromNodeId && req.status === "pending") {
            req.status = "accepted";
          }
        }
      }

      // update outbound request status
      if (draft.outboundRequests) {
        for (const req of draft.outboundRequests) {
          if (req.toNodeId === fromNodeId && req.status === "pending") {
            req.status = "accepted";
          }
        }
      }
    });

    // request the accepted peer's profile so bio/avatar arrive immediately
    // (without this, profile data only populates on next init / page reload)
    protocol.requestProfile(fromNodeId).catch(() => {});

    // friendship is now mutually confirmed on this side (we just received
    // their accept) — grant them access to our profile doc. see the other
    // call site (onFriendRequest's reciprocal branch) for why this call
    // matters at all: without it, no peer's profile doc `.acl` ever gains
    // an entry, so it can never sync to anyone.
    profileStore?.grantViewerRole(fromNodeId);

    deps.onFriendAccepted?.(fromNodeId);
  };
}

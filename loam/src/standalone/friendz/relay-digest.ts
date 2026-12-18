// gossip digest compute and send, and the incoming digest handler (relay of requests and outcomes).

import type { Repo } from "@automerge/automerge-repo";
import { log } from "@freqhole/reliquary/utils";
import type { CanvasDocument } from "../../canvas/canvas-doc";
import type { ProfileStore } from "../../canvas/profile-doc";
import type { FriendzProtocol, GossipDigestMessage } from "../../p2p/friends-protocol";
import type { MessagezDocLike } from "../../storage/local-kv-doc";
import type { SocialDoc } from "../../../widgets/narthex/social/types";
import { applyIncomingFriendRequest, applyRelayedOutboundRequestUpdate, pruneExpiredFriendRequestRelay } from "./friend-requests";
import { mergeGossipDigestKnocks } from "./knocks";
import { mergeGossipDigestProfiles } from "./profiles";
import { FRIEND_REQUEST_TTL_DAYS, TAG, addDays } from "./shared";

export interface GossipDigestSenderDeps {
  repo: Repo;
  sDoc: SocialDoc;
  protocol: FriendzProtocol;
  localNodeId: string;
  narthexDocId: string;
  profileStore?: ProfileStore;
}

export function createGossipDigestSender(deps: GossipDigestSenderDeps): (peerNodeId: string) => Promise<void> {
  const { repo, sDoc, protocol, localNodeId, narthexDocId, profileStore } = deps;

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

  return computeAndSendGossipDigest;
}

export interface GossipDigestHandlerDeps {
  protocol: FriendzProtocol;
  repo: Repo;
  sDoc: SocialDoc;
  localNodeId: string;
  narthexDocId: string;
  profileStore?: ProfileStore;
  messagezHandle: MessagezDocLike | null;
  computeAndSendGossipDigest: (peerNodeId: string) => Promise<void>;
}

export function wireGossipDigestHandlers(deps: GossipDigestHandlerDeps): void {
  const { protocol, repo, sDoc, localNodeId, narthexDocId, profileStore, messagezHandle, computeAndSendGossipDigest } = deps;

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
}

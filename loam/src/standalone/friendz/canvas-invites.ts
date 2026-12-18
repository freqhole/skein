// canvas invite, ack, accept and decline handlers; a leaf module.

import type { Repo } from "@automerge/automerge-repo";
import { log } from "@freqhole/reliquary/utils";
import type { FriendzProtocol } from "../../p2p/friends-protocol";
import type { IrohNetworkAdapter } from "../../p2p/iroh-network-adapter";
import { playNewMessageSound } from "../../sfx";
import type { MessagezDocLike } from "../../storage/local-kv-doc";
import type { SocialDoc } from "../../../widgets/narthex/social/types";
import { TAG } from "./shared";

export interface CanvasInviteHandlersDeps {
  protocol: FriendzProtocol;
  sDoc: SocialDoc;
  messagezHandle: MessagezDocLike | null;
  repo: Repo;
  irohAdapter: IrohNetworkAdapter;
  localNodeId: string;
}

export function wireCanvasInviteHandlers(deps: CanvasInviteHandlersDeps): void {
  const { protocol, sDoc, messagezHandle, repo, irohAdapter, localNodeId } = deps;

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
}

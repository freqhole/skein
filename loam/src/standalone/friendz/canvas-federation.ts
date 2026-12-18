// canvas change watching, dirty canvas flush, canvas update and delete handlers; a leaf module.

import type { DocumentId, Repo } from "@automerge/automerge-repo";
import { log } from "@freqhole/reliquary/utils";
import type { CanvasDocument } from "../../canvas/canvas-doc";
import type { CanvasStore } from "../../canvas/canvas-store";
import { resolveDocReadyCached, watchDocReady } from "../../p2p/doc-ready";
import type { FriendzProtocol } from "../../p2p/friends-protocol";
import type { MessagezDocLike } from "../../storage/local-kv-doc";
import type { SocialDoc } from "../../../widgets/narthex/social/types";
import { TAG } from "./shared";

export interface CanvasFederationDeps {
  repo: Repo;
  store: CanvasStore;
  protocol: FriendzProtocol;
  sDoc: SocialDoc;
  localNodeId: string;
  unsubs: Array<() => void>;
}

export function createCanvasFederation(
  deps: CanvasFederationDeps
): { flushDirtyCanvasUpdates: () => void } {
  const { repo, store, protocol, sDoc, localNodeId, unsubs } = deps;

  // --- canvas update federation: send side ---
  // track which canvas docs we're already watching (by per-widget docId)
  const watchedCanvasWidgets = new Set<string>();
  // canvases with changes since last heartbeat flush
  const dirtyCanvases = new Map<
    string,
    { canvasDocId: string; lastModified: string; widgetCount: number }
  >();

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

  return { flushDirtyCanvasUpdates };
}

export interface CanvasUpdateHandlersDeps {
  protocol: FriendzProtocol;
  repo: Repo;
  narthexDocId: string;
  localNodeId: string;
  messagezHandle: MessagezDocLike | null;
}

export function wireCanvasUpdateHandlers(deps: CanvasUpdateHandlersDeps): void {
  const { protocol, repo, narthexDocId, localNodeId, messagezHandle } = deps;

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
}

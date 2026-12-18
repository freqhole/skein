// gossip profile merge; a leaf module.

import type { DocumentId, Repo } from "@automerge/automerge-repo";
import type { GossipDigestProfileEntry } from "@freqhole/haruspex/protocol";
import { log } from "@freqhole/reliquary/utils";
import type { SocialDoc } from "../../../widgets/narthex/social/types";
import { TAG } from "./shared";

/** fired once per profile-doc pointer merged via {@link mergeGossipDigestProfiles}. */
export interface ProfileRelayInfo {
  peerNodeId: string;
  profileDocId: string;
  relayedBy: string;
}

/**
 * merge a gossip digest's profile-doc pointer entries
 * (docs/hub-and-profile-plan.md section 6's "hub gossip of profile docs")
 * into our own social doc's matching friend `nodeIds` entries, then
 * best-effort kick off an automerge sync for each newly-learned doc id so
 * the actual profile content (not just the pointer) arrives via ordinary
 * CRDT sync from whichever connected peer holds it.
 *
 * only updates a friend we already know about — an entry for a peer we
 * have no `nodeIds` match for is silently skipped (nowhere to record it;
 * this also naturally filters out a stray entry about ourselves, since we
 * don't keep our own node id in our own friends list). sticky/newer-wins,
 * same rule `onProfileResponse` uses for a direct response: only
 * overwrites when the incoming entry is strictly newer, or the existing
 * entry has no doc id yet at all.
 *
 * exported (not just inlined into `initFriendzWiring()`'s `onGossipDigest`
 * handler) so it can be exercised directly in tests, same pattern as
 * `mergeGossipDigestKnocks` above.
 */
export async function mergeGossipDigestProfiles(
  repo: Repo,
  sDoc: SocialDoc,
  msg: { profiles?: GossipDigestProfileEntry[] },
  fromNodeId: string,
  onProfileRelayed?: (info: ProfileRelayInfo) => void
): Promise<void> {
  const entries = msg.profiles ?? [];
  if (entries.length === 0) return;

  const toSync: string[] = [];

  sDoc.change((draft: any) => {
    if (!draft.friends) return;
    for (const entry of entries) {
      for (const friend of draft.friends) {
        if (!friend.nodeIds) continue;
        for (const n of friend.nodeIds) {
          if (n.nodeId !== entry.peerNodeId) continue;
          const isNewer = !n.profileDocId || entry.updatedAt > (n.profileUpdatedAt ?? "");
          if (!isNewer) continue;
          n.profileDocId = entry.profileDocId;
          n.profileUpdatedAt = entry.updatedAt;
          toSync.push(entry.profileDocId);
          onProfileRelayed?.({
            peerNodeId: entry.peerNodeId,
            profileDocId: entry.profileDocId,
            relayedBy: fromNodeId,
          });
        }
      }
    }
  });

  for (const docId of toSync) {
    // brand-new-doc sync-request round-trips can need a moment even after
    // the underlying connection is up (same relay-discovery-lag class of
    // flake documented elsewhere in this codebase — mirrors
    // `p2p-test-bootstrap.ts`'s `joinCanvasForTest()` retry loop: 5
    // attempts, 1s delay) — retry rather than giving up after a single
    // attempt, since this is production code (a real friend relaying a
    // real profile pointer), not just a test-only path.
    let synced = false;
    for (let attempt = 1; attempt <= 8 && !synced; attempt++) {
      try {
        await repo.find(docId as DocumentId);
        synced = true;
        log.debug(
          TAG,
          "gossip digest: synced relayed profile doc:",
          docId.slice(0, 16) + "...",
          "relayed via:",
          fromNodeId.slice(0, 16) + "...",
          "attempt:",
          attempt
        );
      } catch (err) {
        if (attempt === 8) {
          // best effort — sync will catch up once a connection path exists
          log.warn(TAG, "failed to sync gossip-relayed profile doc:", err);
        } else {
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    }
  }
}

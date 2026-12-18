// constants and tiny helpers shared by the friendz modules; imports nothing from them.

import type { DocHandle } from "@automerge/automerge-repo";
import type { SocialState } from "../../../widgets/narthex/social/schema";
import type { SocialDoc } from "../../../widgets/narthex/social/types";

export const TAG = "friendz.wiring";

/** how long a friend request (and its eventual outcome) keeps getting
 *  gossiped through mutual friends/hubs before relay holders give up on
 *  it - an absolute cutoff computed from the original request's send time,
 *  not extended per relay hop. */
export const FRIEND_REQUEST_TTL_DAYS = 60;

/** add `days` days to an ISO timestamp, returning a new ISO timestamp. */
export function addDays(iso: string, days: number): string {
  const base = iso ? new Date(iso).getTime() : Date.now();
  return new Date(base + days * 24 * 60 * 60 * 1000).toISOString();
}
/** wrap an automerge DocHandle as a SocialDoc (for browser/standalone mode) */
export function docHandleAsSocialDoc(handle: DocHandle<any>): SocialDoc {
  return {
    get current(): SocialState {
      return (handle.doc() ?? {}) as SocialState;
    },
    change(fn: (draft: SocialState) => void) {
      handle.change(fn as any);
    },
    on(_event: "change", handler: (state: SocialState) => void): () => void {
      const cb = () => handler((handle.doc() ?? {}) as SocialState);
      handle.on("change", cb);
      return () => handle.off("change", cb);
    },
  };
}

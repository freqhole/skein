// re-exports the friendz wiring from its modules in ./friendz so existing importers keep working.
export { docHandleAsSocialDoc } from "./friendz/shared";
export {
  applyIncomingFriendRequest,
  applyRelayedOutboundRequestUpdate,
  pruneExpiredFriendRequestRelay,
  wireFriendHandlers,
} from "./friendz/friend-requests";
export type {
  FriendHandlersDeps,
  IncomingFriendRequestInfo,
  RelayedOutboundRequestInfo,
} from "./friendz/friend-requests";
export { wireAclChangeHandlers } from "./friendz/acl-change";
export type { AclChangeHandlersDeps } from "./friendz/acl-change";
export {
  approveKnock,
  declineKnock,
  mergeGossipDigestKnocks,
  wireKnockHandlers,
} from "./friendz/knocks";
export type {
  ApproveKnockDeps,
  DeclineKnockDeps,
  KnockHandlersDeps,
  KnockRelayInfo,
} from "./friendz/knocks";
export { mergeGossipDigestProfiles } from "./friendz/profiles";
export type { ProfileRelayInfo } from "./friendz/profiles";
export { initFriendzWiring } from "./friendz";
export type { FriendzWiringDeps, FriendzWiringResult } from "./friendz";

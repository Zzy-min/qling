// Pure-TS kill-switch and governance gate subpath export (zero native ABI).
export {
  KillSwitchController,
  AUTHORIZATION_TIER_RANK,
  classifyToolAuthorizationTier,
  resolveMaxAuthTierFromEnv,
  evaluateGovernanceGate,
  type AuthorizationTier,
  type KillSwitchState,
} from "../guard/kill-switch.js";

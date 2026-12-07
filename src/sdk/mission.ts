// Pure-TS mission manager and AG-UI protocol subpath export (zero native ABI).
export {
  MissionManager,
  isMissionOwnerAlive,
  type MissionProcessProbe,
} from "../mission/manager.js";

export {
  lifecyclePhaseToMissionStatus,
  missionStatusToLifecyclePhase,
  type MissionStatus,
  type MissionLifecyclePhase,
  type MissionPriority,
  type MissionUnknownSideEffect,
  type Mission,
  type MissionEvent,
} from "../mission/types.js";

export {
  mapExecutionEventToAgUi,
  buildA2UiApprovalSurface,
  buildA2UiDiffSurface,
  formatAgUiSseFrame,
  type AgUiEvent,
  type A2UiComponent,
  type A2UiSurfacePayload,
} from "../execution/ag-ui-protocol.js";

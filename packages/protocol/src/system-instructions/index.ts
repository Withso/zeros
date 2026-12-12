
export {
  ADDITIONAL_DIRS_NOTICE,
  CLOUD_COMPUTER_ADMIN_WORKSPACE_NOTICE,
  CODE_AGENT_DESIGN_TERRITORY_NOTICE,
  DESIGN_AGENT_AUTHORITY_NOTICE,
  DESIGN_AGENT_CONTEXT_NOTICE,
  DESIGN_AGENT_WORKSPACE_PREAMBLE,
  SYSTEM_INSTRUCTION_CLOSE,
  SYSTEM_INSTRUCTION_OPEN,
  WORKSPACE_PREAMBLE,
  WORKSPACE_REPOSITORIES_TARGET_LINE,
  WORKSPACE_TARGET_BRANCH_LINE,
} from "./templates";

export {
  buildAdditionalDirsNotice,
  buildAdditionalDirsSystemInstruction,
  buildCodeAgentDesignTerritoryNotice,
  buildDesignAgentNotice,
  effectiveCodeAgentDesignDirectories,
  buildFirstTurnInstructionBody,
  buildFirstTurnSystemInstruction,
  buildWorkspacePreamble,
  prependSystemInstruction,
  wrapSystemInstruction,
} from "./build";
export type { FirstTurnInstructionInput, WorkspaceRepositoryTarget } from "./build";

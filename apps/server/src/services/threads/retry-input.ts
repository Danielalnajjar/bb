import type { PromptInput } from "@bb/domain";
import { isProviderSwitchHistory } from "./provider-switch-history.js";

export function unacceptedRetryInput({
  input,
  inputGroups: groups,
}: {
  input: PromptInput[];
  inputGroups?: PromptInput[][];
}): { input: PromptInput[]; inputGroups?: PromptInput[][] } {
  const agentOnly = (block: PromptInput): PromptInput => ({
    ...block,
    visibility: "agent-only",
  });
  const offset = isProviderSwitchHistory(input[0]) ? 1 : 0;
  return {
    input: input.slice(offset).map(agentOnly),
    ...(groups === undefined
      ? {}
      : {
          inputGroups: groups.map((group, index) =>
            group.slice(index === 0 ? offset : 0).map(agentOnly),
          ),
        }),
  };
}

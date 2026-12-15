import type { PromptInput } from "@get-bb/plugin-sdk/provider-bridge";

const AGENT_LABEL =
  /^\[bb (?:message from thread:([^;\]\s]+)(?:;[^\]]*)?|(?:notice|wake) from (?!crew:owner-ask\])([^\]\s]+)[^\]]*|(background script) [^\]]*)\]/;

export interface AgentMail {
  sender: string;
  item: {
    type: "agent_message";
    author: string;
    recipient: "/root";
    content: Array<{ type: "input_text"; text: string }>;
  };
  turnInput: PromptInput[];
}

export function splitAgentMail(input: PromptInput[]): AgentMail | null {
  const texts = input.flatMap((chunk) =>
    chunk.type === "text" && chunk.text.length > 0 ? [chunk.text] : [],
  );
  const labels = texts.map((text) => AGENT_LABEL.exec(text));
  const first = labels[0];
  if (first == null || labels.some((label) => label === null)) return null;
  const sender = (first[1] ?? first[2] ?? first[3] ?? "bb")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_");
  const author = `/root/${sender}`;
  const payload = texts.join("\n\n");
  return {
    sender,
    item: {
      type: "agent_message",
      author,
      recipient: "/root",
      content: [
        {
          type: "input_text",
          text: `Message Type: MESSAGE\nTask name: /root\nSender: ${author}\nPayload:\n${payload}`,
        },
      ],
    },
    turnInput: [
      {
        type: "text",
        text: `New message from ${sender}; it is in the agent message above.`,
        mentions: [],
      },
      ...input.filter((chunk) => chunk.type !== "text"),
    ],
  };
}

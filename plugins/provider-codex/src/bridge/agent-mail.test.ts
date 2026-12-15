import { expect, it } from "vitest";
import { splitAgentMail } from "./agent-mail.js";

const text = (value: string) => ({
  type: "text" as const,
  text: value,
  mentions: [],
});

it.each([
  ["[bb message from thread:thr_a1]\n\nhi", "thr_a1"],
  ["[bb message from thread:thr_a1; reply later]\n\nhi", "thr_a1"],
  ["[bb notice from crew:card]\nCrew card w-1 done", "crew_card"],
  ["[bb notice from thread-vm:sweep]\nswept", "thread_vm_sweep"],
  ["[bb wake from crew:wait wait_0123abcd] PR merged", "crew_wait"],
  ["[bb background script 7: build]\nFinished", "background_script"],
])("files %j as agent mail from %s", (value, sender) => {
  expect(splitAgentMail([text(value)])?.sender).toBe(sender);
});

it.each([
  "please check the build",
  "see [bb message from thread:thr_a1] above",
  "[bb notice from crew:owner-ask]\nDaniel answered: ship it",
  "[bb automation due:aut_1]\n\nrun the report",
])("keeps %j as a user message", (value) => {
  expect(splitAgentMail([text(value)])).toBeNull();
});

it("keeps a group as a user message when any part was typed", () => {
  expect(
    splitAgentMail([
      text("[bb notice from crew:card]\nCrew card w-1 done"),
      text("and also check the logs"),
    ]),
  ).toBeNull();
});

it("joins a group of labelled parts into one piece of mail", () => {
  const mail = splitAgentMail([
    text("[bb message from thread:thr_a1]\n\none"),
    text("[bb notice from crew:card]\ntwo"),
  ]);
  expect(mail?.item.content[0]?.text).toBe(
    "Message Type: MESSAGE\nTask name: /root\nSender: /root/thr_a1\nPayload:\n[bb message from thread:thr_a1]\n\none\n\n[bb notice from crew:card]\ntwo",
  );
});

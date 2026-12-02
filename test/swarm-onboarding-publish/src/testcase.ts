import type { TestCase } from "@ipab/testlab/case";

export const testcase: TestCase = {
  version: 1,
  title: "swarm-onboarding-publish",
  topology: { clients: ["a"], networks: {} },
  assertions: "assertions.mjs",
  steps: [
    {
      id: "remember",
      client: "a",
      run: "token='IPAB shell smoke'\ncd /home/lab",
      expected: "Client a retains its unexported variable and working directory.",
      assert: ["succeeds"],
    },
    {
      id: "recall",
      client: "a",
      run: "printf '%s\\n%s' \"$token\" \"$PWD\"",
      expected: "The next command observes the same native shell state.",
      assert: ["retained"],
    },
  ],
};

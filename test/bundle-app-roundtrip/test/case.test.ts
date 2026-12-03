import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { appSchema } from "@ipab/cli/devtools";
import { parseTestCase } from "@ipab/testlab/case";
import { parse } from "yaml";
import { testcase } from "../src/testcase.js";

describe("case source contract", { tags: ["unit"] }, () => {
  test("accepts the scenario without importing assertions or starting Docker", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
    expect(testcase.topology.networks).toEqual({
      lan: { clients: ["owner", "consumer"] },
    });
    expect(
      testcase.steps
        .filter((step) => "copy" in step)
        .map((step) => ({ id: step.id, ...step.copy })),
    ).toEqual([
      {
        id: "handoff-config",
        from: "client://owner/home/lab/creation.json",
        to: "client://consumer/home/lab/creation.json",
      },
      {
        id: "handoff-request",
        from: "client://consumer/home/lab/request.json",
        to: "client://owner/home/lab/request.json",
      },
      {
        id: "stage-content",
        from: "bundle:///fixtures/content",
        to: "client://owner/home/lab/content",
      },
      {
        id: "stage-app",
        from: "bundle:///fixtures/app",
        to: "client://owner/home/lab/app",
      },
    ]);
    for (const step of testcase.steps) {
      if (!("run" in step)) continue;
      expect(step.run).not.toContain("node -e");
      expect(step.run).not.toContain("spawnSync");
      expect(step.run).not.toContain("endpoint.json");
      expect(step.run).not.toContain("base64 -d");
      expect(step.run).not.toContain("cat <<'EOF'");
      expect(step.run).not.toContain("for i in");
      expect(step.run).not.toContain("sleep ");
    }

    const byId = (id: string) => {
      const step = testcase.steps.find((entry) => entry.id === id);
      if (!step || !("run" in step)) throw new Error(`Missing run step: ${id}`);
      return step;
    };

    const pivotReady = byId("pivot-ready");
    expect(pivotReady.run).toBe("ipab --json swarm status --refresh");
    expect(pivotReady.retry).toEqual({ timeout: 60_000, interval: 1_000 });

    const indexReady = byId("index-ready");
    expect(indexReady.run).toBe(
      "ipab --json search calculator --refresh --prefix apps --kind bundle",
    );
    expect(indexReady.retry).toEqual({ timeout: 60_000, interval: 1_000 });

    expect(byId("build-content").run).toBe(
      "ipab --json bundle build /home/lab/content --no-import --output /home/lab/content.car > /home/lab/content-build.json && cat /home/lab/content-build.json",
    );
    expect(byId("build-app").run).toContain(
      "ipab --json bundle build /home/lab/content/.bundle-type.yaml --schema-only --no-import --output /home/lab/app/resources/supported-schemas.car > /dev/null &&",
    );
    expect(byId("build-app").run).toContain(
      "ipab --json bundle build /home/lab/app --no-import --output /home/lab/app.car > /home/lab/app-build.json && cat /home/lab/app-build.json",
    );
    expect(byId("open").run).toBe(
      "ipab open --log ipab://work/inputs/calculation",
    );

    const appType: unknown = parse(
      readFileSync(
        new URL("../fixtures/app/.bundle-type.yaml", import.meta.url),
        "utf8",
      ),
    );
    expect(appType).toEqual(appSchema);
  });
});

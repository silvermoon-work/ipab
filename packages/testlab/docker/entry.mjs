import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, writeFile } from "node:fs/promises";

process.umask(0o077);
process.env.IPAB_POINTERS_API_KEY = process.env.TESTLAB_API_KEY;
await mkdir("/home/lab/state", { recursive: true, mode: 0o700 });
if (process.argv[2] === "client") {
  await cp("/opt/testlab/seed/state/kubo-bin", "/home/lab/state/kubo-bin", {
    recursive: true,
  });
  await writeFile("/home/lab/.ready", "1");
  setInterval(() => {}, 60_000);
} else if (process.argv[2] === "worker") {
  const config = {
    name: "ipab-testlab-variables",
    main: "/workspace/bundles/variables-worker/src/index.ts",
    compatibility_date: "2026-01-01",
    durable_objects: {
      bindings: [
        { name: "POINTER", class_name: "PointerObject" },
        { name: "REGISTRY", class_name: "RegistryObject" },
        { name: "SCOPE", class_name: "ScopeObject" },
        { name: "SCOPE_REGISTRY", class_name: "ScopeRegistry" },
      ],
    },
    migrations: [
      {
        tag: "v1",
        new_sqlite_classes: [
          "PointerObject",
          "RegistryObject",
          "ScopeObject",
          "ScopeRegistry",
        ],
      },
    ],
    vars: {
      POINTER_SERVICE: "https://variables.test:8787",
      POINTER_API_KEY_SHA256: createHash("sha256")
        .update(process.env.TESTLAB_API_KEY)
        .digest("hex"),
      ALLOWED_ORIGIN: "",
    },
  };
  await writeFile("/home/lab/wrangler.json", JSON.stringify(config));
  const child = spawn(
    "node",
    [
      "/workspace/bundles/variables-worker/node_modules/wrangler/bin/wrangler.js",
      "dev",
      "--local",
      "--config",
      "/home/lab/wrangler.json",
      "--ip",
      "0.0.0.0",
      "--port",
      "8787",
      "--local-protocol",
      "https",
      "--https-key-path",
      "/opt/testlab/tls/key.pem",
      "--https-cert-path",
      "/opt/testlab/tls/cert.pem",
      "--persist-to",
      "/home/lab/worker-state",
      "--inspector-port",
      "0",
    ],
    { stdio: "inherit" },
  );
  for (const signal of ["SIGTERM", "SIGINT"])
    process.on(signal, () => child.kill(signal));
  child.on("exit", (code) => process.exit(code ?? 1));
} else {
  throw new Error("Expected client or worker role.");
}

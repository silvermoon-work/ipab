import { randomUUID } from "node:crypto";
import { connectIsolatedManagedHome } from "../../dist/managed-home-service.js";

const [account, homeId] = process.argv.slice(2);
const client = await connectIsolatedManagedHome(account);
const home = await client.initialize(homeId, randomUUID());
if (!process.send) throw new Error("Missing managed Home fixture IPC.");
process.send({ identity: home.identity });
process.on("disconnect", () => client.close());
process.on("message", (message) => {
  void (async () => {
    if (message.operation === "close") {
      client.close();
      process.disconnect();
      return;
    }
    if (message.operation !== "write") {
      throw new Error("Unknown managed Home fixture command.");
    }
    const snapshot = await home.snapshot();
    await home.commit({
      expectedHead: snapshot.headCid,
      changes: [
        {
          kind: "bind",
          path: message.path,
          cid: message.cid,
          expect: { kind: "absent" },
        },
      ],
    });
    process.send({ inspection: await home.inspect(message.path) });
  })().catch((error) => {
    process.send({ error: String(error) });
    process.exitCode = 1;
    client.close();
    process.disconnect();
  });
});

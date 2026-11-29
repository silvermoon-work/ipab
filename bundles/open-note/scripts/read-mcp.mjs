import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

if (process.argv.length !== 3)
  throw new Error("Usage: pnpm --filter @ipab/open-note read-mcp <MCP-url>");
const client = new Client({ name: "ipab-open-note-reader", version: "0.0.0" });
try {
  await client.connect(
    new StreamableHTTPClientTransport(new URL(process.argv[2])),
  );
  const resources = await client.listResources();
  const entries = [];
  for (const resource of resources.resources)
    entries.push(await client.readResource({ uri: resource.uri }));
  const tools = await client.listTools();
  const note = await client.callTool({ name: "read_entry", arguments: {} });
  console.log(JSON.stringify({ resources, entries, tools, note }, null, 2));
} finally {
  await client.close();
}

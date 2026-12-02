export interface Topology {
  clients: string[];
  networks: Record<string, { clients: string[] }>;
}

function object(
  value: unknown,
  fields: string[],
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object.`);
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !fields.includes(key)))
    throw new Error(`${label} contains unknown fields.`);
  return record;
}

export function id(value: unknown, label = "ID"): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(value))
    throw new Error(`${label} must match [a-z][a-z0-9-]{0,31}.`);
  return value;
}

function clients(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32)
    throw new Error(`${label} must contain 1–32 client IDs.`);
  const result = Array.from(value, (item: unknown) => id(item, label));
  if (new Set(result).size !== result.length)
    throw new Error(`${label} contains duplicate clients.`);
  return result;
}

export function parseTopology(value: unknown): Topology {
  const root = object(value, ["clients", "networks"], "Topology");
  const declared = clients(root.clients, "Topology.clients");
  if (
    !root.networks ||
    typeof root.networks !== "object" ||
    Array.isArray(root.networks)
  )
    throw new Error("Topology.networks must be an object.");
  const entries = Object.entries(root.networks);
  if (entries.length > 32)
    throw new Error("Topology allows at most 32 networks.");
  const networks: Topology["networks"] = Object.create(
    null,
  ) as Topology["networks"];
  for (const [name, raw] of entries) {
    id(name, "Network ID");
    const network = object(raw, ["clients"], `Network ${name}`);
    const members = clients(network.clients, `Network ${name}.clients`);
    if (members.some((client) => !declared.includes(client)))
      throw new Error(`Network ${name} references an undeclared client.`);
    networks[name] = { clients: members };
  }
  return { clients: declared, networks };
}

export function runId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{32}$/.test(value))
    throw new Error("Run ID must be 32 lowercase hexadecimal characters.");
  return value;
}

export function imageName(value: string): string {
  if (!/^[a-z0-9][a-z0-9./:_-]{0,199}$/.test(value))
    throw new Error("Invalid Docker image reference.");
  return value;
}

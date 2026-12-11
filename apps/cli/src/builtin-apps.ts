export interface BuiltinAppDefinition {
  readonly name: string;
  readonly directory: string;
  readonly reserved?: boolean;
}

export const builtinApps: readonly BuiltinAppDefinition[] = [
  { name: "swarm-explorer", directory: "bundles/swarm-explorer" },
  {
    name: "console",
    directory: "bundles/system-console",
    reserved: true,
  },
] as const;

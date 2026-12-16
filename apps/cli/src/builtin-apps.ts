export interface BuiltinAppDefinition {
  readonly name: string;
  readonly reserved?: boolean;
}

export const builtinApps: readonly BuiltinAppDefinition[] = [] as const;

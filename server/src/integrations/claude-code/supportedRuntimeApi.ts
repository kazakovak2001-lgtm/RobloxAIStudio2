/**
 * The Roblox surface that the browser runtime implements. Generated games must
 * stay inside this list so they can run in the in-app Play viewport.
 *
 * Keep this in sync with the runtime in the Frontend repository
 * (robloxRuntime module in the Frontend repository, runtime folder). Adding an entry here without implementing it
 * in the runtime makes generated games fail at runtime.
 */
export const SUPPORTED_RUNTIME_API = {
  globals: ["Instance", "Vector3", "Color3", "workspace"],
  classes: ["Folder", "Model", "Part", "SpawnLocation", "Workspace"],
  instanceProperties: [
    "Name",
    "ClassName",
    "Parent",
    "Position",
    "Size",
    "Color",
    "Transparency",
    "Anchored",
  ],
  instanceMethods: ["Destroy"],
  constructors: {
    "Instance.new": "(className: string)",
    "Vector3.new": "(x, y, z)",
    "Color3.new": "(r, g, b)",
    "Color3.fromRGB": "(r, g, b in 0-255)",
  },
} as const;

/** Text added to the Claude Code prompt so generated code stays within the supported surface. */
export function supportedRuntimeApiPrompt(): string {
  const api = SUPPORTED_RUNTIME_API;
  return [
    "Use only the Roblox API listed here. Do not use other services, classes, enums, globals, instance properties or methods.",
    `Globals: ${api.globals.join(", ")}.`,
    `Classes for Instance.new: ${api.classes.join(", ")}.`,
    `Instance properties: ${api.instanceProperties.join(", ")}.`,
    `Instance methods: ${api.instanceMethods.join(", ")}.`,
    `Constructors: ${Object.entries(api.constructors)
      .map(([name, signature]) => `${name}${signature}`)
      .join("; ")}.`,
    "Game:GetService, task.wait, RemoteEvent, CollectionService, Humanoid, Touched events and GUI classes are not supported yet. If a feature needs one of them, say so under Blockers in README.md and implement the closest supported behaviour.",
    "Luau syntax: optional type marks go after the type, never on the key. Write a table type as {[Player]: PlayerState?}, not {[Player]?: PlayerState}. Do not use a '?' before ':' in a table field.",
    "Roblox has no Humanoid:Kill() method. To kill a character set humanoid.Health = 0. Call only methods that exist in the Roblox API.",
  ].join("\n");
}

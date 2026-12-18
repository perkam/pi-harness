export type SpaceEvent = { type: "press" | "repeat" | "release"; encoded: boolean };

// Only unmodified Space. Never match bracketed paste or a chunk containing other keys.
export function spaceEvent(data: string): SpaceEvent | undefined {
  if (data === " ") return { type: "press", encoded: false };
  const match = /^\x1b\[32(?::\d*(?::\d*)?)?(?:;1(?::([123]))?)?u$/.exec(data);
  if (!match) return undefined;
  return {
    type: match[1] === "3" ? "release" : match[1] === "2" ? "repeat" : "press",
    encoded: true,
  };
}

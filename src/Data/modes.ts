import type {
  ClassGroup,
  DraftScriptSegment,
  ModeConfig,
  PlayerId,
  ResolvedDraftSegment,
} from "../types";

export const CLASS_GROUPS: ClassGroup[] = [
  { label: "Attack", specialties: ["Attack"] },
  { label: "Anomaly", specialties: ["Anomaly"] },
  { label: "Rupture / Armorer", specialties: ["Rupture", "Armorer"] },
  { label: "Stun", specialties: ["Stun"] },
  { label: "Support / Defense", specialties: ["Support", "Defense"] },
];

export function groupForSpecialty(specialty: string): string {
  return (
    CLASS_GROUPS.find((g) => g.specialties.includes(specialty))?.label ??
    specialty
  );
}

// Rounds are always decisive (a tie replays the round), so regulation can't end
// level. The overtime streak is kept only as a safety net.
export const OVERTIME_STREAK_TO_WIN = 2;

export function roundLabel(round: number, regulationRounds: number): string {
  if (round > regulationRounds) return `OVERTIME - ROUND ${round}`;
  if (round === regulationRounds) return `SUDDEN DEATH - ROUND ${round}`;
  return `ROUND ${round}`;
}

// Writes a draft order as text. A = coin-toss winner, B = coin-toss loser, MOD = a
// draft event. Letters inside one word are one run of picks per player, so
// "ABBA" is A x1, B x2, A x1.
export function parseDraftPattern(pattern: string): DraftScriptSegment[] {
  const script: DraftScriptSegment[] = [];
  for (const word of pattern.trim().split(/\s+/)) {
    if (word === "MOD") {
      script.push({ type: "event" });
      continue;
    }
    for (const letter of word) {
      if (letter !== "A" && letter !== "B")
        throw new Error(`Bad draft pattern word: ${word}`);
      const last = script[script.length - 1];
      if (last?.type === "pick" && last.player === letter && last.count)
        last.count += 1;
      else script.push({ type: "pick", player: letter, count: 1 });
    }
  }
  return script;
}

// Matches A / B to the real players: A is whoever won the coin toss.
export function resolveDraftScript(
  script: DraftScriptSegment[],
  priority: PlayerId | null,
): ResolvedDraftSegment[] {
  const a: PlayerId = priority ?? "p1";
  const b: PlayerId = a === "p1" ? "p2" : "p1";
  return script.map((seg) =>
    seg.type === "pick"
      ? { ...seg, player: seg.player === "A" ? a : b }
      : { type: "event" },
  );
}

export const MODES: Record<"standard" | "swiftplay", ModeConfig> = {
  standard: {
    label: "Standard (11 agents)",
    picksPerPlayer: 11,
    sharedPool: true, // both players may draft the same agent
    minRoster: 3,
    rounds: 9,
    // AFFIX -> 1 -> 2 -> 2 -> AFFIX -> 2 -> 2 -> 2 -> AFFIX -> 2 -> 2 -> 2 -> MOD -> 2 -> 2 -> 1
    interludes: {
      1: ["affix"],
      2: ["modifier"],
      3: ["affix"],
      5: ["affix"],
      6: ["modifier"],
      7: ["affix", "modifier"],
    },
    draftScript: parseDraftPattern("MOD ABBAA MOD BBAABB MOD AABBAA MOD BBAAB"),
  },
  swiftplay: {
    label: "Swiftplay (7 agents)",
    picksPerPlayer: 7,
    sharedPool: false, // players CANNOT draft the same agent
    minRoster: 3,
    rounds: 5,
    // AFFIX -> 1 -> 2 -> 2 -> AFFIX -> 2 -> 2 -> 2 -> AFFIX -> 2 -> 1
    interludes: {
      0: ["modifier"],
      1: ["affix"],
      2: ["modifier"],
      3: ["affix"],
    },
    draftScript: parseDraftPattern("MOD ABBAA MOD BBAABB MOD AAB"),
  },
};

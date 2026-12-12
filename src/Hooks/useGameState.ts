import { useState, useMemo, useRef, useEffect } from "react";
import type {
  Agent,
  Phase,
  PlayerId,
  Mode,
  TimerMode,
  DraftQueueItem,
  RoundLogEntry,
  RoundStage,
  PendingRemoval,
  InterludeKind,
  RoundEffects,
  AffixChoice,
  AffixPickSpec,
} from "../types";
import { AGENTS } from "../Data/agents";
import {
  CLASS_GROUPS,
  MODES,
  groupForSpecialty,
  SUDDEN_DEATH_EXTRA_AGENTS,
  resolveDraftScript,
} from "../Data/modes";
import type { ModifierDef } from "../Data/Events/universalModifiers";
import {
  BOSS_POOL,
  chancesAfterRoll,
  initialBossChances,
  pickBoss,
  type BossChances,
  type Boss,
} from "../Data/bosses";
import { describeAffix } from "../Data/Events/affixes";
import { COOLDOWN_ROUNDS } from "../Data/timers";
import {
  REMOVAL_COUNT,
  VETO_CARD_ID,
  autoFillSquad,
  buildTiers,
  isSquadPickAllowed,
  lossEndsMatch,
  nextCooldowns,
  SQUAD_SIZE,
  removalPlan,
  reorderSquad,
  sanitizeSquad,
} from "../Logic/squadRules";
import {
  anyRevivable,
  contractCandidates,
  eliminatedIds,
  frozenCandidates,
  kamikazeApplies,
  kamikazeCandidates,
  leaderByAgents,
  ownRevivable,
  rollAffixOffer,
  rollModifier,
  dejaVuCandidates as dejaVuCandidatesFor,
  DEJA_VU_TEAM_SIZE,
  rollPresetTeam,
  rollTunnelVision,
  takeFromPool,
  type AffixOffer,
  type InterludeContext,
  restrictionsMatter,
} from "../Logic/interludeRules";
import { hasTime, timeSeconds } from "../Logic/timeInput";
import {
  DraftEventDef,
  ExtraBanTurn,
  PickRestriction,
  SNAP_DECISION_PICKS,
  rollDraftEvent,
} from "../Data/Events/draftEvents";
import { TIMER_CONFIG } from "../Data/timers";
import {
  MORPH_ITEMS,
  SOUL_STONE_AGENT,
  SOUL_STONE_PLUS_AGENT,
  isMorphItem,
  isSoulStone,
  morphOptions,
} from "../Data/morphItems";

const EMPTY_EFFECTS: RoundEffects = {
  modifier: null,
  affix: null,
  horizontal: { p1: false, p2: false },
  timePenalty: { p1: 0, p2: 0 },
  revivedLock: { p1: [], p2: [] },
};

function other(p: PlayerId): PlayerId {
  return p === "p1" ? "p2" : "p1";
}

function randomFrom<T>(arr: T[]): T | undefined {
  if (arr.length === 0) return undefined;
  return arr[Math.floor(Math.random() * arr.length)];
}

// Flattens the mode's explicit draft script into individual queue items —
// e.g. { type: "pick", player: "p1", count: 2 } becomes two consecutive
// { type: "pick", player: "p1" } entries.
function buildDraftQueue(
  mode: Mode,
  priority: PlayerId | null,
): DraftQueueItem[] {
  const cfg = MODES[mode];
  const queue: DraftQueueItem[] = [];
  // A in the script = the coin-toss winner, B = the loser
  resolveDraftScript(cfg.draftScript, priority).forEach((segment) => {
    if (segment.type === "event") {
      queue.push({ type: "event" });
    } else if (segment.player && segment.count) {
      for (let i = 0; i < segment.count; i++) {
        queue.push({ type: "pick", player: segment.player });
      }
    }
  });
  return queue;
}

// A saved moment of the match, used by the host's rewind button.
interface Snapshot {
  key: string; // the milestone this was taken at
  values: unknown[]; // every tracked piece of state, in hook order
  claimed: string[]; // "turn already resolved" markers
  locked: Record<PlayerId, boolean>;
  control: Record<PlayerId, boolean>;
}
const HISTORY_LIMIT = 200;

export function useGameState() {
  // ---- host tempo controls: deliberately NOT part of the saved game state ----
  const [paused, setPaused] = useState(false);
  const [epoch, setEpoch] = useState(0); // bumps on rewind so the screens remount fresh
  const [historyCount, setHistoryCount] = useState(0);
  const historyRef = useRef<Snapshot[]>([]);
  const lastKeyRef = useRef<string | null>(null);
  // Random results are remembered, so rewinding and playing on shows the SAME boss /
  // affix / modifier / event again instead of re-rolling.
  const rollMemoRef = useRef<Map<string, unknown>>(new Map());

  // `useTracked` is useState that also registers itself, so a snapshot can read
  // and restore ALL game state without listing it by hand.
  const trackerRef = useRef<{
    i: number;
    entries: { value: unknown; set: (v: unknown) => void }[];
  }>({ i: 0, entries: [] });
  trackerRef.current.i = 0;
  function useTracked<T>(
    init: T | (() => T),
  ): [T, (v: T | ((prev: T) => T)) => void] {
    const [value, set] = useState<T>(init);
    trackerRef.current.entries[trackerRef.current.i++] = {
      value,
      set: set as (v: unknown) => void,
    };
    return [value, set];
  }

  const [mode, setModeState] = useTracked<Mode>("standard");
  const [timerMode, setTimerMode] = useTracked<TimerMode>("concurrent");
  const [phase, setPhase] = useTracked<Phase>("setup");
  const [names, setNames] = useTracked<{ p1: string; p2: string }>({
    p1: "",
    p2: "",
  });

  const [priority, setPriority] = useTracked<PlayerId | null>(null);
  const [coinResult, setCoinResult] = useTracked<"heads" | "tails" | null>(
    null,
  );

  const [banned, setBanned] = useTracked<string[]>([]);
  const [banIndex, setBanIndex] = useTracked(0);

  const [draftQueue, setDraftQueue] = useTracked<DraftQueueItem[]>([]);
  const [draftPointer, setDraftPointer] = useTracked(0);
  const [rosters, setRosters] = useTracked<Record<PlayerId, Agent[]>>({
    p1: [],
    p2: [],
  });

  // ----- Drafting-event state -----
  const [activeDraftEvent, setActiveDraftEvent] =
    useTracked<DraftEventDef | null>(null);
  const [draftEventLog, setDraftEventLog] = useTracked<DraftEventDef[]>([]);
  const [gatekeeperActive, setGatekeeperActive] = useTracked(false);
  const [pickRestriction, setPickRestriction] = useTracked<
    Record<PlayerId, PickRestriction | null>
  >({ p1: null, p2: null });
  const [extraBans, setExtraBans] = useTracked<ExtraBanTurn[] | null>(null);
  // Burn Notice: the players who still have to drop one of their drafted agents; the
  // first one in the list is on the clock.
  const [burnTurns, setBurnTurns] = useTracked<PlayerId[] | null>(null);
  // Snap Decision: how many of each player's next picks are on the short clock.
  const [snapPicks, setSnapPicks] = useTracked<Record<PlayerId, number>>({
    p1: 0,
    p2: 0,
  });
  const [waveLockedCategories, setWaveLockedCategories] = useTracked<string[]>(
    [],
  );

  const [round, setRound] = useTracked(1);
  const [roundWins, setRoundWins] = useTracked<Record<PlayerId, number>>({
    p1: 0,
    p2: 0,
  });

  // --- Round-loop state (boss roll -> squad select -> score submit) ---
  // Who won the round currently being resolved. Held in state because the loser
  // picks agents to remove on a later render, and the match result can only be
  // decided once that removal is finished.
  const [pendingRoundWinner, setPendingRoundWinner] =
    useTracked<PlayerId | null>(null);
  const [roundStage, setRoundStage] = useTracked<RoundStage>("boss");
  const [currentBoss, setCurrentBoss] = useTracked<Boss | null>(null);
  // Each boss's chance of being rolled; a boss gets rarer every time it comes up.
  const [bossChances, setBossChances] =
    useTracked<BossChances>(initialBossChances);
  // Preset Teams: the team rolled after the reveal. Both players play it; the squads
  // they picked before stay in `squads` and are what the round's consequences hit.
  const [presetTeam, setPresetTeam] = useTracked<string[] | null>(null);
  // Deja Vu: each player's new team, built from the opponent's eliminated agents.
  const [dejaVuPicks, setDejaVuPicks] = useTracked<Record<PlayerId, string[]>>({
    p1: [],
    p2: [],
  });
  const [dejaVuLocked, setDejaVuLocked] = useTracked<Record<PlayerId, boolean>>(
    {
      p1: false,
      p2: false,
    },
  );
  const [dejaVuTeams, setDejaVuTeams] = useTracked<Record<
    PlayerId,
    string[]
  > | null>(null);
  const [squads, setSquads] = useTracked<Record<PlayerId, string[]>>({
    p1: [],
    p2: [],
  });
  const [squadsConfirmed, setSquadsConfirmed] = useTracked<
    Record<PlayerId, boolean>
  >({ p1: false, p2: false });
  // agent id -> rounds of cooldown remaining (0/absent = fully available)
  const [grayedOut, setGrayedOut] = useTracked<
    Record<PlayerId, Record<string, number>>
  >({ p1: {}, p2: {} });
  const [submitted, setSubmitted] = useTracked<Record<PlayerId, boolean>>({
    p1: false,
    p2: false,
  });
  // Per player: in Standard mode both players can own the same agent, so a flat
  // list of ids would wrongly mark the OTHER player's copy as eliminated.
  const [eliminatedThisRound, setEliminatedThisRound] = useTracked<
    Record<PlayerId, string[]>
  >({ p1: [], p2: [] });

  const [timeInputs, setTimeInputsState] = useTracked<
    Record<PlayerId, { minutes: string; seconds: string }>
  >({
    p1: { minutes: "", seconds: "" },
    p2: { minutes: "", seconds: "" },
  });
  const [pendingRemovals, setPendingRemovals] = useTracked<PendingRemoval[]>(
    [],
  );
  const [removalSelection, setRemovalSelection] = useTracked<string[]>([]);
  const [roundLog, setRoundLog] = useTracked<RoundLogEntry[]>([]);

  // ---- rules that reach across rounds ----
  // Bumped when a tied round is replayed, so the replay can be resolved again.
  const [roundAttempt, setRoundAttempt] = useTracked(0);
  // Every agent eliminated FROM each player's roster (Necromancy / Reinforcements).
  const [eliminatedPool, setEliminatedPool] = useTracked<
    Record<PlayerId, Agent[]>
  >({
    p1: [],
    p2: [],
  });
  // Overworked fatigue (kept apart from normal cooldown so Preset Teams can wipe
  // cooldowns without wiping fatigue).
  const [fatigue, setFatigue] = useTracked<
    Record<PlayerId, Record<string, number>>
  >({
    p1: {},
    p2: {},
  });
  // Veto Card: holds until it is used instead of a loss's removal.
  const [veto, setVeto] = useTracked<Record<PlayerId, boolean>>({
    p1: false,
    p2: false,
  });
  // Overtime Contract: agents that are never on cooldown / fatigued again.
  const [immune, setImmune] = useTracked<Record<PlayerId, string[]>>({
    p1: [],
    p2: [],
  });
  // Every agent each player has put in a squad (Horizontal Investment).
  const [playedHistory, setPlayedHistory] = useTracked<
    Record<PlayerId, string[]>
  >({
    p1: [],
    p2: [],
  });
  // Players whose Veto Card was just played automatically to save them from
  // elimination. Shown as a banner until the next squad is being built.
  const [vetoSaved, setVetoSaved] = useTracked<PlayerId[]>([]);
  // Emergency Reinforcements: a loss costs this many agents (0 = the normal 2).
  const [lossPenalty, setLossPenalty] = useTracked<Record<PlayerId, number>>({
    p1: 0,
    p2: 0,
  });
  const [roundEffects, setRoundEffects] =
    useTracked<RoundEffects>(EMPTY_EFFECTS);

  // ---- the between-round screens ----
  const [interludeQueue, setInterludeQueue] = useTracked<InterludeKind[]>([]);
  const [affixOffer, setAffixOffer] = useTracked<AffixOffer | null>(null);
  const [affixChoice, setAffixChoice] = useTracked<AffixChoice | null>(null);
  const [affixSelection, setAffixSelection] = useTracked<string[]>([]);
  const [necroStage, setNecroStage] = useTracked<"sacrifice" | "revive">(
    "sacrifice",
  );
  const [necroSacrificed, setNecroSacrificed] = useTracked<string[]>([]);
  const [modifierRoll, setModifierRoll] = useTracked<ModifierDef | null>(null);

  // ---- squad building that involves the opponent (Puppeteer / Mind Control) ----
  // controlPicks[p] = the agent the OPPONENT chose for p's last slot.
  const [controlPicks, setControlPicks] = useTracked<
    Record<PlayerId, string | null>
  >({
    p1: null,
    p2: null,
  });
  // controlForms[p] = what the OPPONENT chose for a Soul Stone / Invitation they gave
  // p as the last slot (the agent it becomes). null until the opponent has chosen.
  const [controlForms, setControlForms] = useTracked<
    Record<PlayerId, string | null>
  >({
    p1: null,
    p2: null,
  });
  const [controlLocked, setControlLocked] = useTracked<
    Record<PlayerId, boolean>
  >({
    p1: false,
    p2: false,
  });
  // Armory Swap: after both squads are confirmed, each player plays the other's.
  const [swapped, setSwapped] = useTracked(false);
  // Frozen in Time: set when a round with that modifier is decided, used (and cleared)
  // when the NEXT round's squad stage begins.
  //  winner       = who won the frozen round (their exact team plays again)
  //  winnerSquad  = that team, winnerForms = what its Soul Stones / Invitations became
  //  loserKeep    = the loser's agents from that squad who survived the removal
  const [frozenCarry, setFrozenCarry] = useTracked<{
    winner: PlayerId;
    winnerSquad: string[];
    winnerForms: Record<string, string>;
    loserKeep: string[];
  } | null>(null);
  // What Frozen in Time actually did to this round's squads (shown as a hint).
  const [frozenInfo, setFrozenInfo] = useTracked<{
    winner: PlayerId;
    winnerKept: string[]; // the winner's agents carried over (3 = the whole team)
    kept: string[]; // the loser's agents carried over
  } | null>(null);
  // Tunnel Vision: the random agent each player is forced to bring (can't be removed).
  const [forcedPick, setForcedPick] = useTracked<
    Record<PlayerId, string | null>
  >({
    p1: null,
    p2: null,
  });
  // Soul Stone / Invitation items put in this round's squad -> the agent each one
  // turned into. Cleared whenever squads are rebuilt.
  const [morphChoices, setMorphChoices] = useTracked<
    Record<PlayerId, Record<string, string>>
  >({
    p1: {},
    p2: {},
  });
  const [winner, setWinner] = useTracked<PlayerId | null>(null);

  const cfg = MODES[mode];
  // Gatekeeper (standard-mode only, once-per-draft event) overrides the
  // mode's default sharedPool for the rest of the draft once it fires.
  const effectiveSharedPool = cfg.sharedPool && !gatekeeperActive;

  const banTurn: PlayerId | null = priority
    ? banIndex % 2 === 0
      ? priority
      : other(priority)
    : null;
  const draftItem = draftQueue[draftPointer];
  // Seconds on the clock for the current pick: Snap Decision shortens a player's next picks.
  const pickSeconds =
    draftItem?.type === "pick" && draftItem.player && snapPicks[draftItem.player] > 0
      ? TIMER_CONFIG.snapDecisionSeconds
      : TIMER_CONFIG.draftSeconds;
  const pendingRemoval: PendingRemoval | null = pendingRemovals[0] ?? null;

  // Identifies the current draft turn for the on-screen clock. It changes on every
  // pick, every extra ban and when an event card opens/closes.
  const draftTurnKey = `${draftPointer}:${extraBans?.length ?? 0}:${burnTurns?.length ?? 0}:${activeDraftEvent ? "event" : "turn"}`;

  // "Resolve each turn once." A click and a timeout can both fire from the SAME
  // render (e.g. you pick at the exact second the clock hits 0). Both would see
  // the same stale state, so the second one used to add a second agent. Refs
  // update instantly, so whichever call comes first claims the turn and the
  // other is ignored.
  const claimedTurnsRef = useRef<Set<string>>(new Set());
  function claimTurn(key: string): boolean {
    if (claimedTurnsRef.current.has(key)) return false;
    claimedTurnsRef.current.add(key);
    return true;
  }
  const lockedSquadRef = useRef<Record<PlayerId, boolean>>({
    p1: false,
    p2: false,
  });
  const controlLockedRef = useRef<Record<PlayerId, boolean>>({
    p1: false,
    p2: false,
  });

  // How this round's squads get built.
  const modId = roundEffects.modifier?.id ?? null;
  const mindControlTarget: PlayerId | null =
    roundEffects.affix?.id === "mind-control"
      ? roundEffects.affix.target
      : null;
  // Puppeteer: both pick 2. Mind Control: only the leader picks 2. Otherwise 3.
  function mainSizeOf(p: PlayerId): number {
    return modId === "puppeteer" || mindControlTarget === p ? 2 : 3;
  }
  // Does p's LAST slot get chosen by the opponent?
  function hasControlSlot(p: PlayerId): boolean {
    return modId === "puppeteer" || mindControlTarget === p;
  }
  // May the opponent choose p's last slot yet?
  //   Puppeteer: only after BOTH players locked their 2.
  //   Mind Control: as soon as the leader locked their 2.
  function controlOpenFor(p: PlayerId): boolean {
    if (!hasControlSlot(p) || controlLocked[p]) return false;
    return modId === "puppeteer"
      ? squadsConfirmed.p1 && squadsConfirmed.p2
      : squadsConfirmed[p];
  }

  // Everything that restricts which agents a player may put in a squad, merged
  // into one tier map (see Logic/squadRules).
  function tiersFor(p: PlayerId) {
    return buildTiers({
      rosterIds: rosters[p].map((a) => a.id),
      cooldowns: grayedOut[p],
      fatigue: fatigue[p],
      immune: immune[p],
      playedBefore: roundEffects.horizontal[p] ? playedHistory[p] : undefined,
    });
  }
  // What the squad screen counts down: rounds left for cooldown / fatigue / freezing.
  // Horizontal Investment (tier 1) has no countdown; those agents just aren't
  // eligible until the rest of the roster has played.
  // Who is held back from squads and how hard: 0/missing = free, 1 = already played
  // (Horizontal Investment), 2 = cooldown / fatigue / frozen. Held-back agents only
  // unlock when there aren't enough freer ones to fill the squad.
  const squadTiers: Record<PlayerId, Record<string, number>> = {
    p1: tiersFor("p1"),
    p2: tiersFor("p2"),
  };
  // Horizontal Investment still bites while the roster has someone who hasn't played.
  const horizontalActive: Record<PlayerId, boolean> = {
    p1:
      roundEffects.horizontal.p1 &&
      rosters.p1.some((a) => !playedHistory.p1.includes(a.id)),
    p2:
      roundEffects.horizontal.p2 &&
      rosters.p2.some((a) => !playedHistory.p2.includes(a.id)),
  };
  const effectiveCooldowns: Record<PlayerId, Record<string, number>> = {
    p1: {},
    p2: {},
  };
  (["p1", "p2"] as PlayerId[]).forEach((p) => {
    const tiers = tiersFor(p);
    Object.keys(tiers).forEach((id) => {
      if ((tiers[id] ?? 0) >= 2)
        effectiveCooldowns[p][id] = Math.max(
          grayedOut[p][id] ?? 0,
          fatigue[p][id] ?? 0,
          1,
        );
    });
  });

  // Snapshot the between-round rules read from.
  const interludeCtx: InterludeContext = {
    rosters,
    eliminatedPool,
    lastSquads: squads,
    lastWinner: pendingRoundWinner,
    minRoster: cfg.minRoster,
    immune,
    round: round - 1, // the affix screen runs after the round counter has moved on
    veto,
  };

  const bannedGroups = useMemo(
    () =>
      banned
        .map((id) => AGENTS.find((a) => a.id === id)?.specialty)
        .filter((s): s is string => Boolean(s))
        .map(groupForSpecialty),
    [banned],
  );

  const pool = useMemo(() => AGENTS, []);

  function displayName(p: PlayerId | null): string {
    if (!p) return "";
    return names[p] || (p === "p1" ? "Player 1" : "Player 2");
  }

  function setMode(m: Mode) {
    setModeState(m);
  }

  function setName(player: PlayerId, value: string) {
    setNames((n) => ({ ...n, [player]: value }));
  }

  function startGame() {
    setPhase("coin");
  }

  function tossCoin() {
    const result = memoRoll("coin", null, () =>
      Math.random() < 0.5 ? "heads" : "tails",
    );
    setCoinResult(result);
    setPriority(result === "heads" ? "p1" : "p2");
  }

  function confirmPriorityAndBegin() {
    setDraftQueue(buildDraftQueue(mode, priority));
    setPhase("ban");
  }

  // Remembers a random result under (slot + the inputs it depended on). Played again
  // from the same point (after a rewind) it returns the SAME result; if the inputs
  // changed (the host chose differently), it rolls fresh.
  function memoRoll<T>(slot: string, inputs: unknown, make: () => T): T {
    const key = `${slot}|${JSON.stringify(inputs ?? null)}`;
    const memo = rollMemoRef.current;
    if (memo.has(key)) return memo.get(key) as T;
    const value = make();
    memo.set(key, value);
    return value;
  }
  const idsOf = (list: Agent[]) => list.map((a) => a.id);

  // ----- The queue-walking primitive -----
  // Moves the draft pointer to index i and reacts to what's there. Takes
  // the index as a plain argument (rather than reading draftPointer state)
  // so it can safely recurse without hitting stale-closure issues when an
  // event turns out to have no eligible outcome.
  function activateQueueIndex(i: number) {
    setDraftPointer(i);
    if (i >= draftQueue.length) {
      setPhase("gameplay");
      startInterlude(cfg.interludes[0] ?? [], null); // e.g. Swiftplay: MOD before round 1
      return;
    }
    const item = draftQueue[i];
    if (item.type === "event") {
      const eventInputs = {
        mode,
        banned,
        gatekeeperActive,
        firedEventIds: draftEventLog.map((e) => e.id),
        p1: rosters.p1.map((a) => a.id), // eligibility depends on who owns what
        p2: rosters.p2.map((a) => a.id),
      };
      const event = memoRoll(`devent:${i}`, eventInputs, () =>
        rollDraftEvent({ ...eventInputs, pool, rosters }),
      );
      if (event) {
        setActiveDraftEvent(event);
      } else {
        activateQueueIndex(i + 1); // nothing eligible — skip straight through
      }
    }
  }

  function enterDraftPhase() {
    setPhase("draft");
    activateQueueIndex(0);
  }

  function banAgent(agent: Agent) {
    const group = groupForSpecialty(agent.specialty);
    if (bannedGroups.includes(group)) return; // group already locked out
    if (!claimTurn(`ban:${banIndex}`)) return;
    setBanned((b) => [...b, agent.id]);
    if (banIndex + 1 >= CLASS_GROUPS.length) {
      enterDraftPhase();
    } else {
      setBanIndex((i) => i + 1);
    }
  }

  function autoResolveBan() {
    const eligible = pool.filter(
      (a) => !bannedGroups.includes(groupForSpecialty(a.specialty)),
    );
    const pick = randomFrom(eligible);
    if (pick) banAgent(pick);
  }

  // The ONE rule for "may this player draft this agent right now?". Both a manual
  // pick and a timeout auto-pick go through it.
  function canPick(p: PlayerId, a: Agent, r: PickRestriction | null): boolean {
    const owned = (pl: PlayerId) => rosters[pl].some((x) => x.id === a.id);
    // Copycat: the pick must be an agent the opponent already owns (and you don't).
    // This is allowed even in an exclusive pool: it is the one way to share an agent.
    if (r?.kind === "copycat") return owned(other(p)) && !owned(p);
    // can never take an agent you already have; with an exclusive pool, nor one the opponent has
    if (effectiveSharedPool ? owned(p) : owned("p1") || owned("p2"))
      return false;
    if (!r) return !banned.includes(a.id); // normal picks must be unbanned
    if (r.kind === "a-rank") return !a.s_rank && !banned.includes(a.id);
    return (
      !!r.specialties?.includes(a.specialty) &&
      (!!r.includeBanned || !banned.includes(a.id))
    );
  }

  // A forced-pick restriction that nobody can satisfy any more (e.g. every Rupture
  // agent is banned or already taken) is waived for that pick, so the draft can
  // never freeze.
  function effectiveRestriction(p: PlayerId): PickRestriction | null {
    const r = pickRestriction[p];
    if (!r) return null;
    return pool.some((a) => canPick(p, a, r)) ? r : null;
  }
  const effectivePickRestriction: Record<PlayerId, PickRestriction | null> = {
    p1: effectiveRestriction("p1"),
    p2: effectiveRestriction("p2"),
  };

  function draftAgent(agent: Agent) {
    if (!draftItem || draftItem.type !== "pick" || !draftItem.player) return;
    const p = draftItem.player;
    const raw = pickRestriction[p];
    const restriction = effectiveRestriction(p);
    if (rosters[p].length >= cfg.picksPerPlayer) return; // roster already full
    if (!canPick(p, agent, restriction)) return;
    if (!claimTurn(`pick:${draftPointer}`)) return;

    setRosters((r) => ({ ...r, [p]: [...r[p], agent] }));
    // Snap Decision: one of this player's rushed picks is used up
    if (snapPicks[p] > 0) setSnapPicks((s) => ({ ...s, [p]: s[p] - 1 }));

    if (raw) {
      // a restriction that had to be waived is simply used up
      const remaining = restriction ? raw.picksRemaining - 1 : 0;
      setPickRestriction((pr) => ({
        ...pr,
        [p]: remaining > 0 ? { ...raw, picksRemaining: remaining } : null,
      }));
    }

    advanceDraft();
  }

  function autoResolveDraft() {
    if (!draftItem || draftItem.type !== "pick" || !draftItem.player) return;
    const player = draftItem.player;
    const restriction = effectiveRestriction(player);
    const pick = randomFrom(
      pool.filter((a) => canPick(player, a, restriction)),
    );
    if (pick) draftAgent(pick); // reuse draftAgent so restriction bookkeeping stays in one place
  }

  function advanceDraft() {
    activateQueueIndex(draftPointer + 1);
  }

  // ----- Drafting-event resolution -----

  function peekNextScheduledPlayer(): PlayerId {
    for (let i = draftPointer + 1; i < draftQueue.length; i++) {
      const item = draftQueue[i];
      if (item.type === "pick" && item.player) return item.player;
    }
    return "p1";
  }

  function buildAlternatingTurns(
    startPlayer: PlayerId,
    totalTurns: number,
    enforceCategoryLock: boolean,
  ): ExtraBanTurn[] {
    const turns: ExtraBanTurn[] = [];
    let current = startPlayer;
    for (let i = 0; i < totalTurns; i++) {
      turns.push({ player: current, enforceCategoryLock });
      current = other(current);
    }
    return turns;
  }

  // Adds `agent` straight to a player's roster and removes ONE of their
  // still-upcoming scheduled picks from the queue, so total roster size
  // stays fixed at exactly picksPerPlayer no matter how many of these fire.
  function hasUpcomingPick(player: PlayerId): boolean {
    return draftQueue.some(
      (item, i) =>
        i > draftPointer && item.type === "pick" && item.player === player,
    );
  }

  function autoFillPlayerPick(player: PlayerId, agent: Agent) {
    if (!hasUpcomingPick(player)) return; // nothing left to replace -> roster would overflow
    setRosters((r) => ({ ...r, [player]: [...r[player], agent] }));
    setDraftQueue((q) => {
      const idx = q.findIndex(
        (item, i) =>
          i > draftPointer && item.type === "pick" && item.player === player,
      );
      if (idx === -1) return q;
      return [...q.slice(0, idx), ...q.slice(idx + 1)];
    });
  }

  function resolveSoulStone() {
    autoFillPlayerPick("p1", SOUL_STONE_AGENT);
    autoFillPlayerPick("p2", SOUL_STONE_AGENT);
  }

  // Both players get the SAME random agent: an unbanned agent that neither of them
  // owns yet (so it can't duplicate anything already on either roster).
  function resolveForcedRandomAgent() {
    const owned = (id: string) =>
      rosters.p1.some((a) => a.id === id) ||
      rosters.p2.some((a) => a.id === id);

    const { pick } = memoRoll(
      `frand:${draftPointer}`,
      {
        banned,
        p1: idsOf(rosters.p1),
        p2: idsOf(rosters.p2),
      },
      () => ({
        pick: randomFrom(
          pool.filter((a) => !banned.includes(a.id) && !owned(a.id)),
        ),
      }),
    );
    if (pick) {
      autoFillPlayerPick("p1", pick);
      autoFillPlayerPick("p2", pick);
    }
  }

  function resolveEvent() {
    if (!activeDraftEvent) return;
    const event = activeDraftEvent;
    setDraftEventLog((log) => [...log, event]);
    setActiveDraftEvent(null);

    switch (event.id) {
      case "remote-control": {
        advanceDraft();
        return;
      }
      case "ban-wave": {
        setWaveLockedCategories([]);
        setExtraBans(buildAlternatingTurns(peekNextScheduledPlayer(), 5, true));
        return; // extra-ban sub-sequence takes over; queue resumes once it empties
      }
      case "ban-2x": {
        setExtraBans(
          buildAlternatingTurns(peekNextScheduledPlayer(), 4, false),
        );
        return;
      }
      case "ban-1x": {
        setExtraBans(
          buildAlternatingTurns(peekNextScheduledPlayer(), 2, false),
        );
        return;
      }
      case "forced-downgrade": {
        // Applies to each player's NEXT pick only (not their whole next run of picks).
        setPickRestriction({
          p1: hasUpcomingPick("p1")
            ? { kind: "a-rank", picksRemaining: 1 }
            : null,
          p2: hasUpcomingPick("p2")
            ? { kind: "a-rank", picksRemaining: 1 }
            : null,
        });
        advanceDraft();
        return;
      }
      case "soul-stone": {
        resolveSoulStone();
        advanceDraft();
        return;
      }
      case "gatekeeper": {
        setGatekeeperActive(true);
        advanceDraft();
        return;
      }
      case "wild-draft": {
        resolveForcedRandomAgent();
        advanceDraft();
        return;
      }
      case "burn-notice": {
        // Both players drop one drafted agent (the next scheduled player first), then
        // each drafts a replacement. See burnAgent().
        const first = peekNextScheduledPlayer();
        setBurnTurns([first, other(first)]);
        return; // the burn sub-sequence takes over; the draft resumes when it is done
      }
      case "copycat": {
        // Each player's NEXT pick must be an agent the opponent already owns.
        setPickRestriction({
          p1: hasUpcomingPick("p1")
            ? { kind: "copycat", picksRemaining: 1 }
            : null,
          p2: hasUpcomingPick("p2")
            ? { kind: "copycat", picksRemaining: 1 }
            : null,
        });
        advanceDraft();
        return;
      }
      case "snap-decision": {
        setSnapPicks({
          p1: hasUpcomingPick("p1") ? SNAP_DECISION_PICKS : 0,
          p2: hasUpcomingPick("p2") ? SNAP_DECISION_PICKS : 0,
        });
        advanceDraft();
        return;
      }
      default: {
        // Invitations: each player gets the item in place of their next pick. What it
        // becomes is chosen later, when it is put in a squad.
        const item = MORPH_ITEMS[event.id];
        if (item) {
          autoFillPlayerPick("p1", item.agent);
          autoFillPlayerPick("p2", item.agent);
        }
        advanceDraft();
        return;
      }
    }
  }

  // ----- Burn Notice -----

  // The agents a player may drop: their real drafted agents (not Soul Stones / Invitations).
  function burnChoices(p: PlayerId): Agent[] {
    return rosters[p].filter((a) => !isMorphItem(a.id));
  }

  // `player` drops `agentId`: it leaves their roster and is banned. Once both players
  // have dropped, each one gets a replacement pick right away (queue: first, second).
  function burnAgent(player: PlayerId, agentId: string) {
    if (!burnTurns || burnTurns[0] !== player) return;
    if (!burnChoices(player).some((a) => a.id === agentId)) return;
    if (!claimTurn(`burn:${draftPointer}:${burnTurns.length}`)) return;

    setRosters((r) => ({ ...r, [player]: r[player].filter((a) => a.id !== agentId) }));
    setBanned((b) => (b.includes(agentId) ? b : [...b, agentId]));

    const rest = burnTurns.slice(1);
    if (rest.length > 0) {
      setBurnTurns(rest);
      return;
    }
    // everyone has dropped: two replacement picks go in right after this event
    setBurnTurns(null);
    const order: PlayerId[] = [other(player), player]; // whoever dropped first picks first
    setDraftQueue((q) => [
      ...q.slice(0, draftPointer + 1),
      ...order.map((p) => ({ type: "pick" as const, player: p })),
      ...q.slice(draftPointer + 1),
    ]);
    setDraftPointer(draftPointer + 1); // straight onto the first replacement pick
  }

  function autoResolveBurn() {
    if (!burnTurns) return;
    const player = burnTurns[0];
    const pick = randomFrom(burnChoices(player));
    if (pick) burnAgent(player, pick.id);
  }

  // ----- Extra ban sub-sequence (Ban Wave / Ban 2x / Ban 1x) -----

  function resolveExtraBan(agent: Agent) {
    if (!extraBans || extraBans.length === 0) return;
    if (banned.includes(agent.id)) return;
    const turn = extraBans[0];
    if (turn.enforceCategoryLock) {
      const group = groupForSpecialty(agent.specialty);
      if (waveLockedCategories.includes(group)) return;
    }
    if (!claimTurn(`xban:${draftPointer}:${extraBans.length}`)) return;
    if (turn.enforceCategoryLock) {
      const group = groupForSpecialty(agent.specialty);
      setWaveLockedCategories((c) => [...c, group]);
    }
    setBanned((b) => [...b, agent.id]);
    const rest = extraBans.slice(1);
    setExtraBans(rest.length > 0 ? rest : null);
    if (rest.length === 0) {
      advanceDraft();
    }
  }

  function autoResolveExtraBan() {
    if (!extraBans || extraBans.length === 0) return;
    const turn = extraBans[0];
    const eligible = pool.filter((a) => {
      if (banned.includes(a.id)) return false;
      if (
        turn.enforceCategoryLock &&
        waveLockedCategories.includes(groupForSpecialty(a.specialty))
      ) {
        return false;
      }
      return true;
    });
    const pick = randomFrom(eligible);
    if (pick) resolveExtraBan(pick);
  }

  // ----- Boss roll -----

  function rollBoss() {
    const boss = memoRoll(
      `boss:${round}:${roundAttempt}`,
      { chances: bossChances },
      () => pickBoss(BOSS_POOL, bossChances),
    );
    setCurrentBoss(boss);
    if (boss) setBossChances(chancesAfterRoll(BOSS_POOL, bossChances, boss.id));
  }

  // The squads are settled. A secret modifier is announced now, before the round
  // starts; otherwise the round starts straight away.
  function startBattle() {
    if (roundEffects.modifier?.hidden) {
      setRoundStage("reveal");
      return;
    }
    afterReveal();
  }

  // Preset Teams: the squads the players picked stay on the line, but a random team
  // (the same for both) is what actually fights. Shown on its own screen first.
  function afterReveal() {
    if (roundEffects.modifier?.id === "mirror-match") {
      const team = memoRoll(`preset:${round}:${roundAttempt}`, null, () =>
        rollPresetTeam(pool),
      );
      setPresetTeam(team);
      setRoundStage("preset");
      return;
    }
    if (roundEffects.modifier?.id === "deja-vu") {
      // The locked-in squads are set aside (they are still what a loss costs).
      // Each player now builds a new team from the opponent's eliminated agents.
      const enough = (["p1", "p2"] as PlayerId[]).every(
        (p) => dejaVuCandidates(p).length >= DEJA_VU_TEAM_SIZE,
      );
      if (enough) {
        setDejaVuPicks({ p1: [], p2: [] });
        setDejaVuLocked({ p1: false, p2: false });
        setDejaVuTeams(null);
        setRoundStage("dejavu");
        return;
      }
    }
    if (roundEffects.modifier?.id === "reformatting") {
      // Both locked-in squads keep their agents but get a new random ORDER.
      const order = memoRoll(
        `reformat:${round}:${roundAttempt}`,
        { p1: squads.p1, p2: squads.p2 },
        () => ({ p1: reorderSquad(squads.p1), p2: reorderSquad(squads.p2) }),
      );
      if (squads.p1.length > 0 || squads.p2.length > 0) setSquads(order);
    }
    beginScore();
  }

  // ----- Deja Vu team building -----

  function dejaVuCandidates(p: PlayerId): Agent[] {
    return dejaVuCandidatesFor(eliminatedPool, p);
  }

  function toggleDejaVuPick(p: PlayerId, agentId: string) {
    if (roundStage !== "dejavu" || dejaVuLocked[p]) return;
    if (!dejaVuCandidates(p).some((a) => a.id === agentId)) return;
    setDejaVuPicks((picks) => {
      const cur = picks[p];
      if (cur.includes(agentId))
        return { ...picks, [p]: cur.filter((id) => id !== agentId) };
      if (cur.length >= DEJA_VU_TEAM_SIZE) return picks;
      return { ...picks, [p]: [...cur, agentId] };
    });
  }

  // Locks `team` in for `p`. Functional updates, because both players' clocks can run
  // out in the same tick and neither lock may overwrite the other.
  function lockDejaVu(p: PlayerId, team: string[]) {
    setDejaVuPicks((picks) => ({ ...picks, [p]: team }));
    setDejaVuLocked((locked) => ({ ...locked, [p]: true }));
  }

  // Both teams are locked: the score screen opens.
  useEffect(() => {
    if (roundStage !== "dejavu" || !dejaVuLocked.p1 || !dejaVuLocked.p2) return;
    if (!claimTurn(`dejavu:${round}:${roundAttempt}`)) return;
    setDejaVuTeams(dejaVuPicks);
    beginScore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundStage, dejaVuLocked]);

  function confirmDejaVu(p: PlayerId) {
    if (roundStage !== "dejavu" || dejaVuLocked[p]) return;
    if (dejaVuPicks[p].length !== DEJA_VU_TEAM_SIZE) return;
    lockDejaVu(p, dejaVuPicks[p]);
  }

  // Time ran out: keep what was picked and fill the rest at random.
  function autoResolveDejaVu(p: PlayerId) {
    if (roundStage !== "dejavu" || dejaVuLocked[p]) return;
    const team = [...dejaVuPicks[p]];
    const rest = dejaVuCandidates(p).filter((a) => !team.includes(a.id));
    while (team.length < DEJA_VU_TEAM_SIZE && rest.length > 0) {
      const [pick] = rest.splice(Math.floor(Math.random() * rest.length), 1);
      team.push(pick.id);
    }
    lockDejaVu(p, team);
  }

  function acknowledgePreset() {
    if (roundStage !== "preset") return;
    if (!claimTurn(`preset:${round}:${roundAttempt}`)) return;
    beginScore();
  }

  // The reveal screen was acknowledged: the modifier is now public and the round starts.
  function acknowledgeReveal() {
    if (roundStage !== "reveal" || !roundEffects.modifier?.hidden) return;
    if (!claimTurn(`reveal:${round}:${roundAttempt}`)) return;
    setRoundEffects((e) => ({
      ...e,
      modifier: e.modifier ? { ...e.modifier, hidden: false } : null,
    }));
    afterReveal();
  }

  function beginScore() {
    setTimeInputsState({
      p1: { minutes: "", seconds: "" },
      p2: { minutes: "", seconds: "" },
    });
    setSubmitted({ p1: false, p2: false });
    setRoundStage("score");
  }

  function resetSquadBuilding() {
    setSquads({ p1: [], p2: [] });
    setSquadsConfirmed({ p1: false, p2: false });
    lockedSquadRef.current = { p1: false, p2: false };
    controlLockedRef.current = { p1: false, p2: false };
    setControlPicks({ p1: null, p2: null });
    setControlForms({ p1: null, p2: null });
    setControlLocked({ p1: false, p2: false });
    setSwapped(false);
    setForcedPick({ p1: null, p2: null });
    setMorphChoices({ p1: {}, p2: {} });
    setPresetTeam(null);
    setDejaVuPicks({ p1: [], p2: [] });
    setDejaVuLocked({ p1: false, p2: false });
    setDejaVuTeams(null);
  }

  function confirmBossAndBeginSquad() {
    const mod = roundEffects.modifier?.id;
    setVetoSaved([]);
    resetSquadBuilding();
    if (mod === "tunnel-vision") {
      // One random agent each is already in the squad (and locked there). The
      // players still choose the other two.
      const forced = memoRoll(
        `tv:${round}:${roundAttempt}`,
        { p1: idsOf(rosters.p1), p2: idsOf(rosters.p2) },
        () => rollTunnelVision(rosters),
      );
      setSquads(forced);
      setForcedPick({ p1: forced.p1[0] ?? null, p2: forced.p2[0] ?? null });
    }

    // Frozen in Time (from the previous round): each player carries over the agents of
    // that round's team who are still on their roster. The winner normally keeps all 3
    // (locked in); if Kamikaze took 2 of them in between, the 1 left is locked in and
    // they pick 2 new ones. The loser keeps their surviving agent(s) and picks the
    // rest. A carried over agent can't be swapped out. Skipped when
    // this round already forces/controls a squad slot (Tunnel Vision, Puppeteer, Mind
    // Control), because the two rules would fight over the same slots.
    setFrozenInfo(null);
    let bothPreLocked = false;
    if (
      frozenCarry &&
      mod !== "tunnel-vision" &&
      mod !== "puppeteer" &&
      roundEffects.affix?.id !== "mind-control"
    ) {
      const { winner, winnerSquad, winnerForms, loserKeep } = frozenCarry;
      const loser = other(winner);
      const has = (p: PlayerId, id: string) =>
        rosters[p].some((a) => a.id === id);
      // Only agents still on the roster can be carried over (Kamikaze may have taken some).
      const winnerKeep = winnerSquad.filter((id) => has(winner, id));
      const loserKept = loserKeep.filter((id) => has(loser, id));

      const lockedNow = { p1: false, p2: false };
      const nextSquads = { p1: [] as string[], p2: [] as string[] };
      const carry = (p: PlayerId, keep: string[]) => {
        if (keep.length >= SQUAD_SIZE) {
          // the whole team carries over: nothing left to choose
          nextSquads[p] = keep.slice(0, SQUAD_SIZE);
          lockedNow[p] = true;
        } else if (keep.length > 0) {
          // part of the team carries over: it is locked in, the rest is picked as usual
          nextSquads[p] = keep;
          setForcedPick((f) => ({ ...f, [p]: keep[0] }));
        }
      };
      carry(winner, winnerKeep);
      carry(loser, loserKept);
      if (winnerKeep.length > 0)
        setMorphChoices((m) => ({
          ...m,
          [winner]: Object.fromEntries(
            Object.entries(winnerForms).filter(([id]) =>
              winnerKeep.includes(id),
            ),
          ),
        }));
      setSquads(nextSquads);
      lockedSquadRef.current = lockedNow;
      setSquadsConfirmed({ ...lockedNow });
      bothPreLocked = lockedNow.p1 && lockedNow.p2;
      setFrozenInfo({ winner, winnerKept: winnerKeep, kept: loserKept });
    }
    setFrozenCarry(null);

    setRoundStage("squad");
    if (bothPreLocked) startBattle(); // nobody has anything left to choose
  }

  // ----- Squad select -----

  // Restricted agents (cooldown, fatigue, already-played) are grayed out. Lower
  // restriction tiers must be picked first; only then do higher ones unlock.
  function isSquadEligible(player: PlayerId, agentId: string): boolean {
    // an agent that one of the squad's morph items already became can't also be picked
    if (
      !squads[player].includes(agentId) &&
      formsInSquad(player).includes(agentId)
    )
      return false;
    return isSquadPickAllowed(
      rosters[player].map((a) => a.id),
      tiersFor(player),
      squads[player],
      agentId,
      roundEffects.revivedLock[player],
    );
  }

  // ----- Morph items (Soul Stone / Invitations) -----

  const ownedIdsOf = (p: PlayerId) => rosters[p].map((a) => a.id);

  // The agents the morph items in p's squad have turned into (optionally ignoring one item).
  function formsInSquad(p: PlayerId, exceptItem?: string): string[] {
    return squads[p]
      .filter((id) => id !== exceptItem && isMorphItem(id))
      .map((id) => morphChoices[p][id])
      .filter((f): f is string => Boolean(f));
  }

  // What the popup offers for `itemId` right now.
  function morphOptionsFor(p: PlayerId, itemId: string): Agent[] {
    const item = MORPH_ITEMS[itemId];
    if (!item) return [];
    return morphOptions(item, {
      pool,
      banned,
      ownedIds: ownedIdsOf(p),
      takenIds: [
        ...squads[p].filter((id) => !isMorphItem(id)),
        ...formsInSquad(p, itemId),
      ],
    });
  }

  // An Invitation that has become an agent is permanent: the agent takes the item's
  // place in the roster (and the squad) and is an ordinary agent from then on. Soul
  // Stones stay items. An agent the player already owns can't be added twice, so
  // that (Invitation+ only) case stays a temporary form.
  function splitInvitations(
    p: PlayerId,
    squad: string[],
    forms: Record<string, string>,
  ): {
    squad: string[];
    forms: Record<string, string>;
    swaps: Record<string, Agent>;
  } {
    const owned = ownedIdsOf(p);
    const swaps: Record<string, Agent> = {};
    const rest: Record<string, string> = {};
    Object.entries(forms).forEach(([itemId, agentId]) => {
      const agent = pool.find((a) => a.id === agentId);
      const item = MORPH_ITEMS[itemId];
      if (item && !item.soulStone && agent && !owned.includes(agentId))
        swaps[itemId] = agent;
      else rest[itemId] = agentId;
    });
    return {
      squad: squad.map((id) => swaps[id]?.id ?? id),
      forms: rest,
      swaps,
    };
  }

  function applyRosterSwaps(p: PlayerId, swaps: Record<string, Agent>) {
    if (Object.keys(swaps).length === 0) return;
    setRosters((r) => ({
      ...r,
      [p]: r[p].map((a) => swaps[a.id] ?? a),
    }));
    setForcedPick((f) => {
      const forced = f[p];
      return forced && swaps[forced] ? { ...f, [p]: swaps[forced].id } : f;
    });
  }

  // Popup result. For an item that is not in the squad yet this is also the "pick":
  // the item joins the squad together with its chosen form. (A Tunnel Vision item is
  // already in the squad, so only the form is set.)
  function chooseMorph(p: PlayerId, itemId: string, agentId: string) {
    if (squadsConfirmed[p] || lockedSquadRef.current[p]) return;
    if (!morphOptionsFor(p, itemId).some((a) => a.id === agentId)) return;
    if (!squads[p].includes(itemId)) {
      if (squads[p].length >= mainSizeOf(p)) return;
      if (
        !isSquadPickAllowed(
          ownedIdsOf(p),
          tiersFor(p),
          squads[p],
          itemId,
          roundEffects.revivedLock[p],
        )
      )
        return;
      setSquads((s) =>
        s[p].includes(itemId) ? s : { ...s, [p]: [...s[p], itemId] },
      );
    }
    const conv = splitInvitations(
      p,
      squads[p].includes(itemId) ? squads[p] : [...squads[p], itemId],
      { [itemId]: agentId },
    );
    if (conv.swaps[itemId]) {
      // the Invitation is used up: its agent is now a permanent part of the roster
      setSquads((s) => ({
        ...s,
        [p]: s[p].map((id) => (id === itemId ? agentId : id)),
      }));
      applyRosterSwaps(p, conv.swaps);
      return;
    }
    setMorphChoices((m) => ({ ...m, [p]: { ...m[p], [itemId]: agentId } }));
  }

  // Every morph item in `squad` keeps its chosen form; the ones without one (timeout,
  // opponent-chosen slot) get a random legal form.
  function resolveMorphs(p: PlayerId, squad: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    squad.forEach((id) => {
      const form = morphChoices[p][id];
      if (isMorphItem(id) && form) out[id] = form;
    });
    squad.filter(isMorphItem).forEach((id) => {
      if (out[id]) return;
      const options = morphOptions(MORPH_ITEMS[id], {
        pool,
        banned,
        ownedIds: ownedIdsOf(p),
        takenIds: [
          ...squad.filter((x) => !isMorphItem(x)),
          ...Object.values(out),
        ],
      });
      const pick = randomFrom(options);
      if (pick) out[id] = pick.id;
    });
    return out;
  }

  function morphsResolved(p: PlayerId): boolean {
    return squads[p]
      .filter(isMorphItem)
      .every((id) => Boolean(morphChoices[p][id]));
  }

  function toggleSquadAgent(player: PlayerId, agent: Agent) {
    if (squadsConfirmed[player] || lockedSquadRef.current[player]) return;
    if (forcedPick[player] === agent.id) return; // Tunnel Vision's pick is not optional
    if (isMorphItem(agent.id) && squads[player].includes(agent.id)) {
      // taking a morph item out of the squad forgets what it had become
      setMorphChoices((m) => {
        const rest = { ...m[player] };
        delete rest[agent.id];
        return { ...m, [player]: rest };
      });
    }
    const fixed = forcedPick[player] ? [forcedPick[player] as string] : [];
    const rosterIds = rosters[player].map((a) => a.id);
    const tiers = tiersFor(player);
    const lock = roundEffects.revivedLock[player];
    const size = mainSizeOf(player);
    setSquads((s) => {
      const current = s[player];
      if (current.includes(agent.id)) {
        // Deselecting an agent can make a picked restricted agent illegal again.
        const without = current.filter((id) => id !== agent.id);
        return {
          ...s,
          [player]: sanitizeSquad(rosterIds, tiers, without, lock, fixed),
        };
      }
      if (current.length >= size) return s; // this step only takes `size` agents
      if (isMorphItem(agent.id)) return s; // morph items are added through chooseMorph (the popup)
      if (
        current
          .filter(isMorphItem)
          .some((id) => morphChoices[player][id] === agent.id)
      )
        return s; // a morph item in this squad already became this agent
      if (!isSquadPickAllowed(rosterIds, tiers, current, agent.id, lock))
        return s;
      return { ...s, [player]: [...current, agent.id] };
    });
  }

  function confirmSquad(player: PlayerId) {
    if (squads[player].length !== mainSizeOf(player)) return;
    if (!morphsResolved(player)) return; // every Soul Stone / Invitation needs its form
    lockInSquad(player);
  }

  function autoResolveSquad(player: PlayerId) {
    if (squadsConfirmed[player] || lockedSquadRef.current[player]) return;
    const filled = autoFillSquad(
      rosters[player].map((a) => a.id),
      tiersFor(player),
      squads[player],
      roundEffects.revivedLock[player],
      Math.random,
      mainSizeOf(player),
      forcedPick[player] ? [forcedPick[player] as string] : [],
    );
    const conv = splitInvitations(
      player,
      filled,
      resolveMorphs(player, filled),
    );
    setSquads((s) => ({ ...s, [player]: conv.squad }));
    setMorphChoices((m) => ({ ...m, [player]: conv.forms }));
    applyRosterSwaps(player, conv.swaps);
    lockInSquad(player);
  }

  // The squad stage ends when everyone locked their picks AND every
  // opponent-chosen slot has been locked.
  function finishSquadStageIfDone() {
    const mainDone = lockedSquadRef.current.p1 && lockedSquadRef.current.p2;
    const controlDone = (["p1", "p2"] as PlayerId[]).every(
      (p) => !hasControlSlot(p) || controlLockedRef.current[p],
    );
    if (!mainDone || !controlDone) return;
    if (modId === "armory-swap") setSwapped(true); // each plays the OTHER's squad
    startBattle();
  }

  function lockInSquad(player: PlayerId) {
    // The ref makes this safe if confirm + timeout (or both players' timeouts)
    // fire in the same render: each player locks once and nobody's lock is lost.
    if (lockedSquadRef.current[player]) return;
    lockedSquadRef.current = { ...lockedSquadRef.current, [player]: true };
    setSquadsConfirmed({ ...lockedSquadRef.current });
    finishSquadStageIfDone();
  }

  // ----- The opponent picks your last agent (Puppeteer / Mind Control) -----
  // `controller` is the player doing the choosing; the agent goes to the OTHER one.

  function isControlEligible(controller: PlayerId, agentId: string): boolean {
    const target = other(controller);
    if (squads[target].includes(agentId)) return false; // already one of their 2 picks
    if (formsInSquad(target).includes(agentId)) return false; // one of their items already became it
    return isSquadPickAllowed(
      rosters[target].map((a) => a.id),
      tiersFor(target),
      squads[target],
      agentId,
      roundEffects.revivedLock[target],
    );
  }

  function toggleControlPick(controller: PlayerId, agent: Agent) {
    const target = other(controller);
    if (!controlOpenFor(target) || controlLockedRef.current[target]) return;
    if (!isControlEligible(controller, agent.id)) return;
    // A Soul Stone / Invitation is picked through the form popup (chooseControlForm).
    if (isMorphItem(agent.id)) return;
    setControlForms((f) => ({ ...f, [target]: null }));
    setControlPicks((c) => ({
      ...c,
      [target]: c[target] === agent.id ? null : agent.id,
    }));
  }

  // The controller gives their opponent a Soul Stone / Invitation AND decides which
  // agent it becomes (instead of a random one).
  function chooseControlForm(
    controller: PlayerId,
    itemId: string,
    agentId: string,
  ) {
    const target = other(controller);
    if (!controlOpenFor(target) || controlLockedRef.current[target]) return;
    if (!isMorphItem(itemId) || !isControlEligible(controller, itemId)) return;
    if (!morphOptionsFor(target, itemId).some((a) => a.id === agentId)) return;
    setControlPicks((c) => ({ ...c, [target]: itemId }));
    setControlForms((f) => ({ ...f, [target]: agentId }));
  }

  function lockControl(target: PlayerId, agentId: string) {
    if (controlLockedRef.current[target]) return;
    controlLockedRef.current = { ...controlLockedRef.current, [target]: true };
    setControlLocked({ ...controlLockedRef.current });
    setControlPicks((c) => ({ ...c, [target]: agentId }));
    // the chosen agent becomes the target's last squad slot
    if (isMorphItem(agentId)) {
      // the opponent chose a Soul Stone / Invitation for them, and the form they
      // picked is used (only if they ran out of time is it rolled)
      const full = [...squads[target], agentId];
      const forms = resolveMorphs(target, full);
      const chosenForm = controlForms[target];
      if (
        chosenForm &&
        morphOptionsFor(target, agentId).some((a) => a.id === chosenForm)
      )
        forms[agentId] = chosenForm;
      const conv = splitInvitations(target, full, forms);
      setSquads((s) => ({ ...s, [target]: conv.squad }));
      setMorphChoices((m) => ({ ...m, [target]: conv.forms }));
      applyRosterSwaps(target, conv.swaps);
    } else {
      setSquads((s) => ({ ...s, [target]: [...s[target], agentId] }));
    }
    finishSquadStageIfDone();
  }

  function confirmControl(controller: PlayerId) {
    const target = other(controller);
    const pick = controlPicks[target];
    if (!pick || !controlOpenFor(target)) return;
    if (!isControlEligible(controller, pick)) return;
    // a Soul Stone / Invitation also needs the form the controller chose for it
    if (isMorphItem(pick) && !controlForms[target]) return;
    lockControl(target, pick);
  }

  function autoResolveControl(controller: PlayerId) {
    const target = other(controller);
    if (!controlOpenFor(target) || controlLockedRef.current[target]) return;
    const current = controlPicks[target];
    const options = rosters[target].filter((a) =>
      isControlEligible(controller, a.id),
    );
    const chosen =
      current && options.some((a) => a.id === current)
        ? current
        : randomFrom(options)?.id;
    if (chosen) lockControl(target, chosen);
  }

  // ----- Score submission -----

  function setTimeInput(
    player: PlayerId,
    field: "minutes" | "seconds",
    value: string,
  ) {
    setTimeInputsState((t) => ({
      ...t,
      [player]: { ...t[player], [field]: value },
    }));
  }

  function confirmPlayerTime(player: PlayerId) {
    const t = timeInputs[player];
    if (!hasTime(t)) return;

    const next = { ...submitted, [player]: true };
    setSubmitted(next);
    if (next.p1 && next.p2) {
      resolveRoundNormal();
    }
  }

  function resolveRoundNormal() {
    // "Hold on, Wait for me!" adds its seconds to the target's total time.
    const t1 = timeSeconds(timeInputs.p1) + roundEffects.timePenalty.p1;
    const t2 = timeSeconds(timeInputs.p2) + roundEffects.timePenalty.p2;
    const loser: PlayerId | null = t1 === t2 ? null : t1 < t2 ? "p2" : "p1";
    finalizeRound(loser, t1, t2, "score");
  }

  // A player timing out is treated as a loss by default
  function handleTimeout(player?: PlayerId) {
    if (submitted.p1 && submitted.p2) return;

    if (!player && !submitted.p1 && !submitted.p2) {
      finalizeDoubleLoss();
      return;
    }

    const loser: PlayerId = player ?? (submitted.p1 ? "p2" : "p1");
    const t1 =
      submitted.p1 && hasTime(timeInputs.p1) ? timeSeconds(timeInputs.p1) : 0;
    const t2 =
      submitted.p2 && hasTime(timeInputs.p2) ? timeSeconds(timeInputs.p2) : 0;
    finalizeRound(loser, t1, t2, "timeout");
  }

  // Soul Stones stay visible on the removal screen, already selected and
  // locked. It counts toward the removal count, so the loser only chooses the
  // rest. Nothing leaves the roster until the removal is confirmed.
  function removalCountFor(p: PlayerId): number {
    return lossPenalty[p] > 0 ? lossPenalty[p] : REMOVAL_COUNT;
  }

  function buildPendingRemovalFor(loser: PlayerId): PendingRemoval {
    const count = removalCountFor(loser);
    // Soul Stones used in a lost round are always removed first.
    const { pool, locked } = removalPlan({
      squad: squads[loser],
      rosterIds: rosters[loser].map((a) => a.id),
      // Preset Teams and Armory Swap alike: the loser pays with the squad they built
      // (the agents they meant to fight with), never with whatever they ended up playing.
      wholeRoster: false,
      count,
      isForced: isSoulStone, // Invitations become real agents once used
    });
    return { player: loser, count, pool, locked, veto: veto[loser] };
  }

  // Remember who has played (Horizontal Investment): the squads the players picked.
  function recordPlayed() {
    setPlayedHistory((h) => ({
      p1: Array.from(new Set([...h.p1, ...squads.p1])),
      p2: Array.from(new Set([...h.p2, ...squads.p2])),
    }));
  }

  function finalizeRound(
    loser: PlayerId | null,
    t1: number,
    t2: number,
    outcome: RoundLogEntry["outcome"],
  ) {
    if (!claimTurn(`round:${round}:${roundAttempt}`)) return; // this attempt was already resolved
    const winnerOfRound = loser ? other(loser) : null;
    setRoundLog((log) => [
      ...log,
      {
        round,
        t1,
        t2,
        winner: winnerOfRound,
        boss: currentBoss?.name,
        outcome,
      },
    ]);
    recordPlayed();

    // A tied round is simply played again (new boss) until somebody wins, so
    // there is always a clear leader when an affix screen comes up.
    if (!loser) {
      replayRound({ p1: [], p2: [] });
      return;
    }

    setRoundWins((w) => ({ ...w, [other(loser)]: w[other(loser)] + 1 }));
    setPendingRoundWinner(other(loser));

    // Removal takes `count` agents; a loser who couldn't field a full squad
    // afterwards has lost the match, unless they hold a Veto Card: on the verge
    // of elimination it is played automatically as a lifeline (nothing is removed).
    if (
      lossEndsMatch(
        rosters[loser].length,
        cfg.minRoster,
        removalCountFor(loser),
      )
    ) {
      if (!veto[loser]) {
        setWinner(other(loser));
        setPhase("gameover");
        return;
      }
      const nextVeto = { ...veto, [loser]: false };
      setVeto(nextVeto);
      setVetoSaved([loser]);
      setEliminatedThisRound({ p1: [], p2: [] });
      finishRoundAndAdvance({ p1: [], p2: [] }, other(loser), {
        rosters,
        eliminatedPool,
        veto: nextVeto,
      });
      return;
    }

    const removal = buildPendingRemovalFor(loser);
    setPendingRemovals([removal]);
    setRemovalSelection(removal.locked ?? []);
  }

  // Nobody submitted a time: both players pay the removal, then the round is replayed.
  function finalizeDoubleLoss() {
    if (!claimTurn(`round:${round}:${roundAttempt}`)) return;
    setRoundLog((log) => [
      ...log,
      {
        round,
        t1: 0,
        t2: 0,
        winner: null,
        boss: currentBoss?.name,
        outcome: "double-timeout",
      },
    ]);
    recordPlayed();
    setPendingRoundWinner(null); // nobody won this round

    // On the verge of elimination a Veto Card is played automatically; without one
    // the player loses the match.
    const onVerge = (p: PlayerId) =>
      lossEndsMatch(rosters[p].length, cfg.minRoster, removalCountFor(p));
    if (onVerge("p1") && !veto.p1) {
      setWinner("p2");
      setPhase("gameover");
      return;
    }
    if (onVerge("p2") && !veto.p2) {
      setWinner("p1");
      setPhase("gameover");
      return;
    }
    const saved = (["p1", "p2"] as PlayerId[]).filter(
      (p) => onVerge(p) && veto[p],
    );
    if (saved.length > 0) {
      const nextVeto = {
        p1: veto.p1 && !saved.includes("p1"),
        p2: veto.p2 && !saved.includes("p2"),
      };
      setVeto(nextVeto);
      setVetoSaved(saved);
    }

    const removals = (["p1", "p2"] as PlayerId[])
      .filter((p) => !saved.includes(p))
      .map(buildPendingRemovalFor);
    if (removals.length === 0) {
      // both were saved by their cards: nothing to remove, the round is replayed
      setEliminatedThisRound({ p1: [], p2: [] });
      finishRoundAndAdvance({ p1: [], p2: [] }, null, {
        rosters,
        eliminatedPool,
        veto: {
          p1: veto.p1 && !saved.includes("p1"),
          p2: veto.p2 && !saved.includes("p2"),
        },
      });
      return;
    }
    setPendingRemovals(removals);
    setRemovalSelection(removals[0].locked ?? []);
  }

  // Same round number, new boss, fresh squads. Active modifiers/affixes stay on.
  function replayRound(eliminated: Record<PlayerId, string[]>) {
    setGrayedOut((g) => ({
      p1: Object.fromEntries(
        Object.entries(g.p1).filter(([id]) => !eliminated.p1.includes(id)),
      ),
      p2: Object.fromEntries(
        Object.entries(g.p2).filter(([id]) => !eliminated.p2.includes(id)),
      ),
    }));
    setEliminatedThisRound({ p1: [], p2: [] });
    setRoundAttempt((a) => a + 1);
    setCurrentBoss(null);
    resetSquadBuilding();
    setSubmitted({ p1: false, p2: false });
    setRoundStage("boss");
  }

  // Returns true if the match just ended.
  function proceedAfterRound(): boolean {
    // From the last regulation round on every round is a Sudden Death. If the score
    // is level afterwards (e.g. 4-3, then the trailing player wins -> 4-4), another
    // Sudden Death follows, and it decides the match.
    if (round >= cfg.rounds && roundWins.p1 !== roundWins.p2) {
      setWinner(roundWins.p1 > roundWins.p2 ? "p1" : "p2");
      setPhase("gameover");
      return true;
    }
    setRound((r) => r + 1);
    return false;
  }

  // Both players are down to 3 or 4 agents (minimum roster + 1): little left to
  // trade, so the match skips straight to the Sudden Death round (the last regulation
  // round), whichever round it is now.
  function skipsToSuddenDeath(rosters: Record<PlayerId, Agent[]>): boolean {
    const limit = cfg.minRoster + SUDDEN_DEATH_EXTRA_AGENTS;
    return (
      round + 1 < cfg.rounds &&
      rosters.p1.length <= limit &&
      rosters.p2.length <= limit
    );
  }

  function finishRoundAndAdvance(
    eliminated: Record<PlayerId, string[]>,
    roundWinner: PlayerId | null,
    projected: {
      rosters: Record<PlayerId, Agent[]>;
      eliminatedPool: Record<PlayerId, Agent[]>;
      veto?: Record<PlayerId, boolean>;
    },
  ) {
    if (roundWinner === null) {
      replayRound(eliminated); // double timeout: removals are done, the round repeats
      return;
    }

    const nextGrayed: Record<PlayerId, Record<string, number>> = {
      p1: {},
      p2: {},
    };
    // Nitro Fueled: the agents each player selected are energized, so playing this
    // round does not put them on cooldown (they can be picked again next round).
    // Frozen in Time needs the same: the teams that fought must be playable again.
    const energized =
      roundEffects.modifier?.id === "nitro-fueled" ||
      roundEffects.modifier?.id === "frozen-in-time";
    (["p1", "p2"] as PlayerId[]).forEach((p) => {
      nextGrayed[p] = nextCooldowns({
        rosterIds: rosters[p].map((a) => a.id),
        cooldowns: grayedOut[p],
        squad: squads[p],
        eliminated: eliminated[p], // only THIS player's eliminations
        cooldownRounds: COOLDOWN_ROUNDS,
        immune: energized ? [...immune[p], ...squads[p]] : immune[p],
      });
    });
    setGrayedOut(nextGrayed);
    // Frozen in Time: next round the winner replays this exact team and the loser keeps
    // the agents of theirs that survived the removal (normally exactly one).
    if (roundEffects.modifier?.id === "frozen-in-time") {
      const loser = other(roundWinner);
      setFrozenCarry({
        winner: roundWinner,
        winnerSquad: [...squads[roundWinner]],
        winnerForms: { ...morphChoices[roundWinner] },
        loserKeep: squads[loser].filter((id) =>
          projected.rosters[loser].some((a) => a.id === id),
        ),
      });
    } else {
      setFrozenCarry(null);
    }
    // Overworked fatigue ticks down once per decided round.
    setFatigue((f) => {
      const tick = (m: Record<string, number>) =>
        Object.fromEntries(
          Object.entries(m)
            .filter(([, n]) => n - 1 > 0)
            .map(([id, n]) => [id, n - 1]),
        );
      return { p1: tick(f.p1), p2: tick(f.p2) };
    });
    // Everything else lasted this one round; Horizontal Investment stays until
    // the player's whole roster has played.
    setRoundEffects((e) => ({ ...EMPTY_EFFECTS, horizontal: e.horizontal }));
    setEliminatedThisRound({ p1: [], p2: [] });
    setCurrentBoss(null);

    if (proceedAfterRound()) return;
    if (skipsToSuddenDeath(projected.rosters)) {
      setRound(cfg.rounds); // skipped rounds and their affix / modifier screens are dropped
      startInterlude([], null);
      return;
    }
    // Between rounds: affix / modifier screens, then the boss roll.
    startInterlude(cfg.interludes[round] ?? [], {
      rosters: projected.rosters,
      eliminatedPool: projected.eliminatedPool,
      lastSquads: squads,
      lastWinner: roundWinner,
      minRoster: cfg.minRoster,
      immune,
      round, // the round that just ended (the counter moves on after this call)
      veto: projected.veto ?? veto,
    });
  }

  function toggleRemoval(agentId: string) {
    const locked = pendingRemoval?.locked ?? [];
    if (agentId === VETO_CARD_ID) {
      // The Veto Card stands in for the whole removal: it replaces any picks, and
      // clicking it again goes back to the forced ones.
      if (!pendingRemoval?.veto) return;
      setRemovalSelection((sel) =>
        sel.includes(VETO_CARD_ID) ? locked : [VETO_CARD_ID],
      );
      return;
    }
    if (locked.includes(agentId)) return; // Soul Stones used this round are always removed
    setRemovalSelection((sel) => {
      const base = sel.includes(VETO_CARD_ID) ? locked : sel; // picking an agent drops the card
      return base.includes(agentId)
        ? base.filter((id) => id !== agentId)
        : [...base, agentId];
    });
  }

  function confirmRemoval() {
    const current = pendingRemovals[0];
    if (!current) return;
    // Using the Veto Card means nothing is eliminated at all (Soul Stones included).
    const usedVeto = !!current.veto && removalSelection.includes(VETO_CARD_ID);
    if (!usedVeto) {
      if (removalSelection.length !== current.count) return;
      if (!(current.locked ?? []).every((id) => removalSelection.includes(id)))
        return;
    }
    const { player } = current;
    const removedIds = usedVeto ? [] : removalSelection;

    const removedAgents = rosters[player].filter((a) =>
      removedIds.includes(a.id),
    );
    const nextRosters = {
      ...rosters,
      [player]: rosters[player].filter((a) => !removedIds.includes(a.id)),
    };
    const nextPool = {
      ...eliminatedPool,
      [player]: [
        ...eliminatedPool[player],
        ...removedAgents.filter((a) => !isSoulStone(a.id)),
      ],
    };
    const nextVeto = usedVeto ? { ...veto, [player]: false } : veto;
    setRosters(nextRosters);
    setEliminatedPool(nextPool);
    setVeto(nextVeto);
    if (!usedVeto) {
      setLossPenalty((l) => ({ ...l, [player]: 0 })); // the heavier loss has been paid
    }

    const allEliminated: Record<PlayerId, string[]> = {
      ...eliminatedThisRound,
      [player]: [...eliminatedThisRound[player], ...removedIds],
    };
    setEliminatedThisRound(allEliminated);

    const rest = pendingRemovals.slice(1);
    setPendingRemovals(rest);
    setRemovalSelection(rest[0]?.locked ?? []);

    if (rest.length === 0) {
      finishRoundAndAdvance(allEliminated, pendingRoundWinner, {
        rosters: nextRosters,
        eliminatedPool: nextPool,
        veto: nextVeto,
      });
    }
  }

  // ===================== Between-round screens =====================

  // Shows the next screen in the queue (affix / modifier), or goes to the boss roll.
  function startInterlude(
    queue: InterludeKind[],
    ctx: InterludeContext | null,
  ) {
    if (queue.length === 0) {
      setInterludeQueue([]);
      setRoundStage("boss");
      return;
    }
    const [head, ...rest] = queue;
    setInterludeQueue(rest);

    if (head === "modifier") {
      const elim = eliminatedIds(ctx?.eliminatedPool ?? eliminatedPool);
      const roll = memoRoll(
        `modroll:${round}:${queue.join("+")}`,
        { elim },
        () => rollModifier(Math.random, elim),
      );
      if (!roll) {
        startInterlude(rest, ctx);
        return;
      }
      setModifierRoll(roll);
      setRoundStage("modifier");
      return;
    }

    // affix: the player with MORE agents is the leader and gets the negative; the
    // player with fewer agents chooses. Level on agents = no leader = no affix.
    const leader = ctx ? leaderByAgents(ctx.rosters) : null;
    const exclude = rest.includes("modifier") ? ["mind-control"] : [];
    const offer =
      ctx && leader
        ? memoRoll(
            `affixoffer:${round}`,
            {
              leader,
              exclude,
              p1: idsOf(ctx.rosters.p1),
              p2: idsOf(ctx.rosters.p2),
              pool1: idsOf(ctx.eliminatedPool.p1),
              pool2: idsOf(ctx.eliminatedPool.p2),
              last: ctx.lastSquads,
              winner: ctx.lastWinner,
              immune: ctx.immune,
              ended: ctx.round,
            },
            () => rollAffixOffer(ctx, leader, Math.random, exclude),
          )
        : null;
    if (!offer) {
      startInterlude(rest, ctx);
      return;
    }
    setAffixOffer(offer);
    setAffixChoice(null);
    setAffixSelection([]);
    setNecroStage("sacrifice");
    setNecroSacrificed([]);
    setRoundStage("affix");
  }

  // The LOSING player decides: a positive for themselves, or a negative for the leader.
  function chooseAffix(kind: "positive" | "negative") {
    if (!affixOffer || affixChoice) return;
    const def = kind === "positive" ? affixOffer.positive : affixOffer.negative;
    if (!def) return;
    if (!claimTurn(`affix-choice:${round}`)) return; // first click wins, even in the same render
    setAffixChoice({
      def,
      target: kind === "positive" ? affixOffer.chooser : affixOffer.leader,
    });
    setAffixSelection([]);
    setNecroStage("sacrifice");
    setNecroSacrificed([]);
  }

  // What the picker under the reveal screen should offer for the chosen affix.
  function computeAffixPick(): AffixPickSpec | null {
    if (!affixChoice) return null;
    const { def, target } = affixChoice;
    const roster = rosters[target];
    const byId = (ids: string[]) => roster.filter((a) => ids.includes(a.id));
    const wasted = (label: string): AffixPickSpec => ({
      candidates: [],
      min: 0,
      max: 0,
      label,
      noEffect: true,
    });
    switch (def.id) {
      case "horizontal-investment":
      case "overworked":
        return restrictionsMatter(interludeCtx, target)
          ? null
          : wasted("NO EFFECT — squads already use the whole roster.");
      case "kamikaze":
        if (!kamikazeApplies(interludeCtx, target))
          return wasted(
            "NO EFFECT — Kamikaze can't touch this player right now.",
          );
        return {
          candidates: byId(kamikazeCandidates(interludeCtx, target)),
          min: 2,
          max: 2,
          label: "CHOOSE 2 AGENTS FROM LAST ROUND TO ELIMINATE",
        };
      case "overtime-contract": {
        const c = byId(contractCandidates(interludeCtx, target));
        return c.length
          ? {
              candidates: c,
              min: 1,
              max: 1,
              label: "CHOOSE 1 AGENT TO WORK OVERTIME",
            }
          : wasted(
              "NO EFFECT — nobody from last round is left to work overtime.",
            );
      }
      case "emergency-reinforcements":
        return {
          candidates: ownRevivable(interludeCtx, target),
          min: 1,
          max: 1,
          label: "CHOOSE 1 ELIMINATED AGENT TO BRING BACK",
        };
      case "soul-stone-affix":
      case "soul-stone-plus-affix":
        return {
          candidates: roster.filter((a) => !isSoulStone(a.id)),
          min: 1,
          max: 1,
          label: "CHOOSE 1 AGENT TO DISCARD",
        };
      case "spell-of-necromancy": {
        const revivable = anyRevivable(interludeCtx, target);
        if (necroStage === "sacrifice") {
          const cand = roster.filter((a) => !isSoulStone(a.id));
          return {
            candidates: cand,
            min: 0,
            max: Math.min(2, revivable.length, cand.length),
            label: "CHOOSE 1 OR 2 OF YOUR AGENTS TO SWAP OUT",
            optional: true,
          };
        }
        return {
          candidates: revivable,
          min: necroSacrificed.length,
          max: necroSacrificed.length,
          label: `CHOOSE ${necroSacrificed.length} ELIMINATED AGENT${necroSacrificed.length > 1 ? "S" : ""} TO REVIVE`,
        };
      }
      case "frozen-assets": {
        if (!restrictionsMatter(interludeCtx, target))
          return wasted("NO EFFECT — squads already use the whole roster.");
        const c = frozenCandidates(
          interludeCtx,
          target,
          Object.keys(fatigue[target]),
        );
        const n = Math.min(2, c.length);
        return n
          ? {
              candidates: c,
              min: n,
              max: n,
              label: `CHOOSE ${n} AGENT${n > 1 ? "S" : ""} FROM ${displayName(target).toUpperCase()}'S ROSTER TO FREEZE`,
            }
          : wasted("NO EFFECT — there is nobody left to freeze.");
      }
      default:
        return null;
    }
  }

  function toggleAffixPick(agentId: string) {
    const spec = computeAffixPick();
    if (!spec || !spec.candidates.some((a) => a.id === agentId)) return;
    setAffixSelection((sel) => {
      if (sel.includes(agentId)) return sel.filter((id) => id !== agentId);
      if (sel.length >= spec.max) return sel; // the list is full (grayed out)
      return [...sel, agentId];
    });
  }

  function dropCooldownEntries(p: PlayerId, ids: string[]) {
    const strip = (m: Record<string, number>) =>
      Object.fromEntries(Object.entries(m).filter(([id]) => !ids.includes(id)));
    setGrayedOut((g) => ({ ...g, [p]: strip(g[p]) }));
    setFatigue((f) => ({ ...f, [p]: strip(f[p]) }));
  }

  function finishAffix(
    def: AffixChoice["def"],
    target: PlayerId,
    note: string,
  ) {
    setRoundEffects((e) => ({
      ...e,
      affix: {
        id: def.id,
        title: def.title,
        desc: affixOffer
          ? describeAffix(def, {
              leader: displayName(affixOffer.leader),
              trailer: displayName(affixOffer.chooser),
              viewer: null,
            })
          : "",
        polarity: def.polarity,
        target,
        note,
      },
    }));
    setAffixOffer(null);
    setAffixChoice(null);
    setAffixSelection([]);
    setNecroSacrificed([]);
    setNecroStage("sacrifice");
    startInterlude(interludeQueue, null);
  }

  // The CONTINUE / CONFIRM / SKIP button under the affix reveal.
  function confirmAffix() {
    if (!affixChoice) return;
    const { def, target } = affixChoice;
    const spec = computeAffixPick();
    const sel = affixSelection;

    // Necromancy, step 1: the list of your own agents. Nothing chosen = Skip.
    if (
      def.id === "spell-of-necromancy" &&
      necroStage === "sacrifice" &&
      sel.length > 0
    ) {
      setNecroSacrificed(sel);
      setAffixSelection([]);
      setNecroStage("revive");
      return;
    }
    if (spec && !spec.noEffect && !spec.optional && sel.length < spec.min)
      return;
    if (
      spec &&
      !spec.noEffect &&
      necroStage === "revive" &&
      sel.length !== spec.min
    )
      return;
    if (!claimTurn(`affix:${round}`)) return; // confirm once per screen

    const dropped = (ids: string[]) => {
      const agents = rosters[target].filter(
        (a) => ids.includes(a.id) && !isSoulStone(a.id),
      );
      setEliminatedPool((ep) => ({
        ...ep,
        [target]: [...ep[target], ...agents],
      }));
      dropCooldownEntries(target, ids);
    };
    let note = "";

    switch (def.id) {
      case "horizontal-investment":
        if (spec?.noEffect) {
          note = "No effect.";
          break;
        }
        setRoundEffects((e) => ({
          ...e,
          horizontal: { ...e.horizontal, [target]: true },
        }));
        break;
      case "hold-on-wait-for-me":
        setRoundEffects((e) => ({
          ...e,
          timePenalty: { ...e.timePenalty, [target]: 10 },
        }));
        break;
      case "overworked": {
        if (spec?.noEffect) {
          note = "No effect.";
          break;
        }
        const victims = memoRoll(
          `overworked:${round}:${target}`,
          { roster: idsOf(rosters[target]), immune: immune[target] },
          () => {
            const left = rosters[target].filter(
              (a) => !immune[target].includes(a.id),
            );
            const out: Agent[] = [];
            while (out.length < 1 && left.length) {
              out.push(
                ...left.splice(Math.floor(Math.random() * left.length), 1),
              );
            }
            return out;
          },
        );
        if (victims.length) {
          setFatigue((f) => ({
            ...f,
            [target]: {
              ...f[target],
              ...Object.fromEntries(victims.map((v) => [v.id, 2])),
            },
          }));
          note = `${victims.map((v) => v.name).join(" and ")} ${victims.length > 1 ? "are" : "is"} fatigued for 2 rounds.`;
        }
        break;
      }
      case "frozen-assets": {
        const frozen = rosters[target].filter((a) => sel.includes(a.id));
        if (!spec?.noEffect && frozen.length) {
          setFatigue((f) => ({
            ...f,
            [target]: {
              ...f[target],
              ...Object.fromEntries(frozen.map((a) => [a.id, 2])),
            },
          }));
          note = `${frozen.map((a) => a.name).join(" and ")} ${frozen.length > 1 ? "are" : "is"} frozen for 2 rounds.`;
        } else note = "No effect.";
        break;
      }
      case "veto-card":
        setVeto((v) => ({ ...v, [target]: true }));
        note =
          "Veto Card ready: use it instead of removing agents on your next loss.";
        break;
      case "kamikaze":
        if (!spec?.noEffect && sel.length === 2) {
          setRosters((r) => ({
            ...r,
            [target]: r[target].filter((a) => !sel.includes(a.id)),
          }));
          dropped(sel);
          note = "2 Agents eliminated.";
        } else note = "No effect.";
        break;
      case "overtime-contract":
        if (!spec?.noEffect && sel.length === 1) {
          setImmune((i) => ({ ...i, [target]: [...i[target], sel[0]] }));
          dropCooldownEntries(target, sel);
          note = "Immune to fatigue from now on.";
        } else note = "No effect.";
        break;
      case "emergency-reinforcements": {
        const back = ownRevivable(interludeCtx, target).find(
          (a) => a.id === sel[0],
        );
        if (back) {
          setRosters((r) => ({ ...r, [target]: [...r[target], back] }));
          setEliminatedPool((ep) => takeFromPool(ep, target, [back.id]));
          setLossPenalty((l) => ({ ...l, [target]: 3 }));
          note = `${back.name} is back. Next loss costs 3 Agents.`;
        }
        break;
      }
      case "soul-stone-affix":
      case "soul-stone-plus-affix":
        if (sel.length === 1) {
          setRosters((r) => ({
            ...r,
            [target]: r[target].map((a) =>
              a.id === sel[0]
                ? def.id === "soul-stone-plus-affix"
                  ? SOUL_STONE_PLUS_AGENT
                  : SOUL_STONE_AGENT
                : a,
            ),
          }));
          dropped(sel);
        }
        break;
      case "spell-of-necromancy": {
        if (
          necroSacrificed.length === 0 ||
          sel.length !== necroSacrificed.length
        ) {
          note = "Skipped — no Agents swapped.";
          break;
        }
        const revived = anyRevivable(interludeCtx, target).filter((a) =>
          sel.includes(a.id),
        );
        setRosters((r) => ({
          ...r,
          [target]: [
            ...r[target].filter((a) => !necroSacrificed.includes(a.id)),
            ...revived,
          ],
        }));
        const sacrificedAgents = rosters[target].filter((a) =>
          necroSacrificed.includes(a.id),
        );
        setEliminatedPool((ep) => {
          const taken = takeFromPool(ep, target, sel);
          return {
            ...taken,
            [target]: [...taken[target], ...sacrificedAgents],
          };
        });
        dropCooldownEntries(target, necroSacrificed);
        if (revived.length === 2) {
          // the two revived agents can't both play in the next battle (unless forced)
          setRoundEffects((e) => ({
            ...e,
            revivedLock: {
              ...e.revivedLock,
              [target]: revived.map((a) => a.id),
            },
          }));
        }
        note = `Swapped ${necroSacrificed.length} Agent${necroSacrificed.length > 1 ? "s" : ""}.`;
        break;
      }
    }
    finishAffix(def, target, note);
  }

  // Universal modifier: reveal, acknowledge, and it applies to the next battle.
  function acknowledgeModifier() {
    if (!modifierRoll) return;
    if (!claimTurn(`mod:${round}:${interludeQueue.length}`)) return;
    setRoundEffects((e) => ({
      ...e,
      modifier: {
        id: modifierRoll.id,
        title: modifierRoll.title,
        hidden: !!modifierRoll.secret,
      },
    }));
    setModifierRoll(null);
    startInterlude(interludeQueue, null);
  }

  function resetGame() {
    historyRef.current = [];
    lastKeyRef.current = null;
    rollMemoRef.current = new Map();
    setHistoryCount(0);
    setPaused(false);
    setEpoch((n) => n + 1);
    setPhase("setup");
    setNames({ p1: "", p2: "" });
    setPriority(null);
    setCoinResult(null);
    setBanned([]);
    setBanIndex(0);
    setDraftQueue([]);
    setDraftPointer(0);
    setRosters({ p1: [], p2: [] });
    setActiveDraftEvent(null);
    setDraftEventLog([]);
    setGatekeeperActive(false);
    setPickRestriction({ p1: null, p2: null });
    setExtraBans(null);
    setBurnTurns(null);
    setSnapPicks({ p1: 0, p2: 0 });
    setWaveLockedCategories([]);
    setRound(1);
    setRoundWins({ p1: 0, p2: 0 });
    setPendingRoundWinner(null);
    setRoundStage("boss");
    setCurrentBoss(null);
    setBossChances(initialBossChances());
    setPresetTeam(null);
    setDejaVuPicks({ p1: [], p2: [] });
    setDejaVuLocked({ p1: false, p2: false });
    setDejaVuTeams(null);
    setSquads({ p1: [], p2: [] });
    setSquadsConfirmed({ p1: false, p2: false });
    setGrayedOut({ p1: {}, p2: {} });
    setSubmitted({ p1: false, p2: false });
    setEliminatedThisRound({ p1: [], p2: [] });
    claimedTurnsRef.current = new Set();
    lockedSquadRef.current = { p1: false, p2: false };
    setRoundAttempt(0);
    setEliminatedPool({ p1: [], p2: [] });
    setFatigue({ p1: {}, p2: {} });
    setVeto({ p1: false, p2: false });
    setVetoSaved([]);
    setFrozenCarry(null);
    setFrozenInfo(null);
    setImmune({ p1: [], p2: [] });
    setPlayedHistory({ p1: [], p2: [] });
    setLossPenalty({ p1: 0, p2: 0 });
    setRoundEffects(EMPTY_EFFECTS);
    setInterludeQueue([]);
    setAffixOffer(null);
    setAffixChoice(null);
    setAffixSelection([]);
    setNecroStage("sacrifice");
    setNecroSacrificed([]);
    setModifierRoll(null);
    setControlPicks({ p1: null, p2: null });
    setControlForms({ p1: null, p2: null });
    setControlLocked({ p1: false, p2: false });
    controlLockedRef.current = { p1: false, p2: false };
    setSwapped(false);
    setForcedPick({ p1: null, p2: null });
    setMorphChoices({ p1: {}, p2: {} });
    setTimeInputsState({
      p1: { minutes: "", seconds: "" },
      p2: { minutes: "", seconds: "" },
    });
    setPendingRemovals([]);
    setRemovalSelection([]);
    setRoundLog([]);
    setWinner(null);
  }

  const affixPick = computeAffixPick();

  // ===================== Host tempo: history, rewind, pause =====================

  // A snapshot is saved whenever a MEANINGFUL step happens (a ban, a pick, a locked
  // squad, a confirmed time, an affix choice...). Tentative clicks - toggling an
  // agent, typing a time - don't count, so one rewind press undoes one real action.
  const milestoneKey = JSON.stringify([
    phase,
    roundStage,
    round,
    roundAttempt,
    winner,
    priority,
    coinResult,
    banned.length,
    banIndex,
    draftPointer,
    extraBans?.length ?? -1,
    activeDraftEvent?.id ?? null,
    draftEventLog.length,
    rosters.p1.length,
    rosters.p2.length,
    roundWins,
    roundLog.length,
    squadsConfirmed,
    controlLocked,
    dejaVuLocked,
    submitted,
    swapped,
    pendingRemovals.length,
    interludeQueue.length,
    affixOffer ? 1 : 0,
    affixChoice?.def.id ?? null,
    necroStage,
    necroSacrificed.length,
    modifierRoll?.id ?? null,
    currentBoss?.name ?? null,
    roundEffects.modifier?.id ?? null,
    roundEffects.affix?.id ?? null,
  ]);

  function takeSnapshot(): Snapshot {
    return {
      key: milestoneKey,
      values: trackerRef.current.entries.map((e) => e.value),
      claimed: Array.from(claimedTurnsRef.current),
      locked: { ...lockedSquadRef.current },
      control: { ...controlLockedRef.current },
    };
  }

  useEffect(() => {
    if (phase === "setup") return; // history starts at the coin toss
    if (lastKeyRef.current === milestoneKey) return;
    lastKeyRef.current = milestoneKey;
    const h = historyRef.current;
    h.push(takeSnapshot());
    if (h.length > HISTORY_LIMIT) h.shift();
    setHistoryCount(h.length);
  });

  // Back one step: restores every piece of game state (and the "already resolved"
  // markers) to how it was at the previous milestone. Clocks start fresh.
  function rewind() {
    const h = historyRef.current;
    if (h.length < 2) return;
    h.pop();
    const target = h[h.length - 1];
    trackerRef.current.entries.forEach((e, i) => e.set(target.values[i]));
    claimedTurnsRef.current = new Set(target.claimed);
    lockedSquadRef.current = { ...target.locked };
    controlLockedRef.current = { ...target.control };
    lastKeyRef.current = target.key;
    setHistoryCount(h.length);
    setEpoch((n) => n + 1);
  }

  function togglePause() {
    setPaused((v) => !v);
  }
  const battleSquads: Record<PlayerId, string[]> = presetTeam
    ? { p1: presetTeam, p2: presetTeam }
    : dejaVuTeams
      ? dejaVuTeams
      : swapped
        ? { p1: squads.p2, p2: squads.p1 }
        : squads;
  // morph forms belong to whoever built the squad, so they swap along with it
  const battleMorphs: Record<PlayerId, Record<string, string>> = presetTeam ||
  dejaVuTeams
    ? { p1: {}, p2: {} }
    : swapped
      ? { p1: morphChoices.p2, p2: morphChoices.p1 }
      : morphChoices;

  return {
    mode,
    timerMode,
    phase,
    draftTurnKey,
    names,
    priority,
    coinResult,
    banned,
    banIndex,
    draftQueue,
    draftPointer,
    rosters,
    activeEvent: activeDraftEvent,
    eventLog: draftEventLog,
    gatekeeperActive,
    pickRestriction: effectivePickRestriction, // what the UI should enforce for the current pick
    extraBans,
    burnTurns,
    burnChoices,
    burnAgent,
    autoResolveBurn,
    pickSeconds,
    snapPicks,
    waveLockedCategories,
    round,
    roundWins,
    roundStage,
    currentBoss,
    squads,
    squadsConfirmed,
    grayedOut: effectiveCooldowns, // everything the squad screen should gray out
    rawCooldowns: grayedOut, // only the normal "played last round" cooldown
    fatigue,
    immune,
    playedHistory,
    lossPenalty,
    horizontalActive,
    squadTiers,
    eliminatedPool,
    roundAttempt,
    roundEffects,
    affixOffer,
    affixChoice,
    affixSelection,
    affixPick,
    necroStage,
    necroSacrificed,
    modifierRoll,
    paused,
    togglePause,
    rewind,
    canRewind: historyCount > 1,
    historyCount,
    epoch,
    squadPlan: {
      mainSize: { p1: mainSizeOf("p1"), p2: mainSizeOf("p2") },
      hasControlSlot: { p1: hasControlSlot("p1"), p2: hasControlSlot("p2") },
      controlOpen: { p1: controlOpenFor("p1"), p2: controlOpenFor("p2") },
      controlPicks,
      controlForms,
      controlLocked,
      forced: forcedPick,
      frozen: frozenInfo,
    },
    battleSquads, // what each player actually plays (swapped under Armory Swap)
    morphChoices,
    battleMorphs,
    presetTeam,
    dejaVuPicks,
    dejaVuLocked,
    dejaVuCandidates,
    toggleDejaVuPick,
    confirmDejaVu,
    autoResolveDejaVu,
    veto,
    vetoSaved,
    acknowledgePreset,
    morphOptionsFor,
    chooseMorph,
    submitted,
    timeInputs,
    pendingRemoval,
    removalSelection,
    roundLog,
    winner,

    cfg,
    effectiveSharedPool,
    banTurn,
    draftItem,
    bannedGroups,
    pool,
    displayName,
    isSquadEligible,
    isControlEligible,
    chooseControlForm,
    toggleControlPick,
    confirmControl,
    autoResolveControl,
    chooseAffix,
    toggleAffixPick,
    confirmAffix,
    acknowledgeModifier,
    acknowledgeReveal,

    setMode,
    setTimerMode,
    setName,
    startGame,
    tossCoin,
    confirmPriorityAndBegin,
    banAgent,
    autoResolveBan,
    draftAgent,
    autoResolveDraft,
    resolveEvent,
    resolveExtraBan,
    autoResolveExtraBan,
    rollBoss,
    confirmBossAndBeginSquad,
    toggleSquadAgent,
    confirmSquad,
    autoResolveSquad,
    setTimeInput,
    confirmPlayerTime,
    handleTimeout,
    toggleRemoval,
    confirmRemoval,
    resetGame,
  };
}

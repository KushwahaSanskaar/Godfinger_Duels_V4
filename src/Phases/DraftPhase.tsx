import { useTurnTimer } from "../Hooks/useTurnTimer";
import type { Agent, DraftQueueItem, GameEvent, PlayerId } from "../types";
import { Card } from "../Components/Card";
import { AgentPool } from "../Components/AgentPool";
import { EventOverlay } from "../Components/EventOverlay";
import { HudStatusPortal } from "../Components/HudStatusPortal";
import { Timer } from "../Components/Timer";
import { Notice } from "../Components/Notice";
import { TIMER_CONFIG } from "../Data/timers";
import { groupForSpecialty } from "../Data/modes";
import type { ExtraBanTurn, PickRestriction } from "../Data/Events/draftEvents";

interface DraftPhaseProps {
  pool: Agent[];
  banned: string[];
  draftItem: DraftQueueItem | undefined;
  activeEvent: GameEvent | null;
  rosters: Record<PlayerId, Agent[]>;
  picksPerPlayer: number;
  sharedPool: boolean;
  pickRestriction: Record<PlayerId, PickRestriction | null>;
  extraBans: ExtraBanTurn[] | null;
  burnPlayer: PlayerId | null;
  burnChoices: Agent[]; //
  pickSeconds: number; //
  waveLockedCategories: string[];
  gatekeeperActive: boolean;
  turnKey: string;
  displayName: (p: PlayerId | null) => string;
  onDraft: (agent: Agent) => void;
  onResolveEvent: () => void;
  onTimeout: () => void;
  onResolveExtraBan: (agent: Agent) => void;
  onExtraBanTimeout: () => void;
  onBurn: (player: PlayerId, agentId: string) => void;
  onBurnTimeout: () => void;
  selectedAgent: Agent | null;
  onAgentSelect: (agent: Agent | null) => void;
}

function restrictionLabel(restriction: PickRestriction): string {
  if (restriction.kind === "a-rank") return "must pick an A-Rank Agent";
  if (restriction.kind === "copycat")
    return "must pick an Agent the opponent already owns";
  const specs = restriction.specialties?.join("/") ?? "";
  return `must pick a ${specs} Agent${restriction.includeBanned ? " (banned agents allowed)" : ""}`;
}

function restrictionTitle(restriction: PickRestriction): string {
  if (restriction.kind === "copycat") return "COPYCAT";
  return restriction.kind === "a-rank" ? "A-RANK ONLY" : "SPECIALTY LOCK";
}

export function DraftPhase({
  pool,
  draftItem,
  activeEvent,
  rosters,
  banned,
  picksPerPlayer,
  sharedPool,
  pickRestriction,
  extraBans,
  burnPlayer,
  burnChoices,
  pickSeconds,
  waveLockedCategories,
  gatekeeperActive,
  turnKey,
  displayName,
  onDraft,
  onResolveEvent,
  onTimeout,
  onResolveExtraBan,
  onExtraBanTimeout,
  onBurn,
  onBurnTimeout,
  selectedAgent,
  onAgentSelect,
}: DraftPhaseProps) {
  const inExtraBans = !!extraBans && extraBans.length > 0;
  const pickPlayer = draftItem?.type === "pick" ? draftItem.player : undefined;
  const inBurn = !activeEvent && !inExtraBans && !!burnPlayer;
  const isPickTurn = !activeEvent && !inExtraBans && !inBurn && !!pickPlayer;
  // Snap Decision: this pick is on a shortened clock
  const snapNow = isPickTurn && pickSeconds < TIMER_CONFIG.draftSeconds;
  const clockSeconds = isPickTurn ? pickSeconds : TIMER_CONFIG.draftSeconds;

  // The clock restarts whenever turnKey changes (next pick, next extra ban, or an
  // event card opening/closing) and only runs on a pick or extra-ban turn.
  const timeLeft = useTurnTimer(
    clockSeconds,
    turnKey,
    isPickTurn || inExtraBans || inBurn,
    inBurn ? onBurnTimeout : inExtraBans ? onExtraBanTimeout : onTimeout,
  );

  // "+" invitations let a banned agent of the right specialty be picked, so
  // suppress the ban-X overlay entirely for that one turn.
  const currentRestriction = pickPlayer ? pickRestriction[pickPlayer] : null;
  const effectiveBanned = currentRestriction?.includeBanned ? [] : banned;
  const restrictedPlayer =
    !activeEvent && !inExtraBans && currentRestriction ? pickPlayer : undefined;

  return (
    <div className="space-y-4">
      {(gatekeeperActive || restrictedPlayer || snapNow) && (
        <div className="flex gap-4">
          {snapNow && pickPlayer && (
            <Notice
              className="border-event bg-[#2B2410] text-event-light"
              title="SNAP DECISION"
            >
              <span className={pickPlayer === "p1" ? "text-p1" : "text-p2"}>
                {displayName(pickPlayer).toUpperCase()}
              </span>{" "}
              HAS {pickSeconds} SECONDS TO PICK
            </Notice>
          )}
          {gatekeeperActive && (
            <Notice
              className="border-p2 bg-[#30151D] text-danger-soft"
              title="GATEKEEPER ACTIVE"
            >
              NO SHARED PICKS FOR THE REST OF THIS DRAFT
            </Notice>
          )}
          {restrictedPlayer && currentRestriction && (
            <Notice
              className="border-event bg-[#2B2410] text-event-light"
              title={restrictionTitle(currentRestriction)}
            >
              <span
                className={restrictedPlayer === "p1" ? "text-p1" : "text-p2"}
              >
                {displayName(restrictedPlayer).toUpperCase()}
              </span>{" "}
              {restrictionLabel(currentRestriction).toUpperCase()}
            </Notice>
          )}
        </div>
      )}

      {activeEvent ? (
        <EventOverlay event={activeEvent} onAcknowledge={onResolveEvent} />
      ) : inBurn && burnPlayer ? (
        <Card className="space-y-3">
          <HudStatusPortal>
            <Timer timeLeft={timeLeft} total={clockSeconds} turnKey={turnKey} />
          </HudStatusPortal>
          <Notice
            className="border-event bg-[#2B2410] text-event-light"
            title="BURN NOTICE"
          >
            <span className={burnPlayer === "p1" ? "text-p1" : "text-p2"}>
              {displayName(burnPlayer).toUpperCase()}
            </span>{" "}
            DROPS 1 DRAFTED AGENT. IT IS BANNED, THEN A REPLACEMENT IS DRAFTED.
          </Notice>
          <AgentPool
            agents={burnChoices}
            banned={[]}
            showBanOverlay={false}
            selection={(a) =>
              a.id === selectedAgent?.id
                ? burnPlayer === "p2"
                  ? "selected-p2"
                  : "selected-p1"
                : "none"
            }
            onClick={onAgentSelect}
            onConfirm={(a) => {
              onBurn(burnPlayer, a.id);
              onAgentSelect(null);
            }}
            confirmLabel="DROP & BAN"
          />
        </Card>
      ) : inExtraBans && extraBans ? (
        <Card className="space-y-3">
          <HudStatusPortal>
            <Timer timeLeft={timeLeft} total={clockSeconds} turnKey={turnKey} />
          </HudStatusPortal>
          <AgentPool
            agents={pool}
            banned={banned}
            showBanOverlay={true}
            unavailable={(a) =>
              extraBans[0].enforceCategoryLock &&
              waveLockedCategories.includes(groupForSpecialty(a.specialty))
            }
            selection={(a) =>
              a.id === selectedAgent?.id
                ? extraBans[0].player === "p2"
                  ? "selected-p2"
                  : "selected-p1"
                : "none"
            }
            onClick={onAgentSelect}
            onConfirm={(a) => {
              onResolveExtraBan(a);
              onAgentSelect(null);
            }}
            confirmLabel="BAN"
          />
        </Card>
      ) : pickPlayer ? (
        <Card className="space-y-3">
          <HudStatusPortal>
            <Timer timeLeft={timeLeft} total={clockSeconds} turnKey={turnKey} />
          </HudStatusPortal>
          <AgentPool
            agents={pool}
            banned={effectiveBanned}
            showBanOverlay={true}
            unavailable={(a) => {
              const ownedByCurrentPlayer = rosters[pickPlayer].some(
                (agent) => agent.id === a.id,
              );
              if (currentRestriction?.kind === "copycat") {
                // only an agent the opponent owns (and you don't) can be picked
                const opp = pickPlayer === "p1" ? "p2" : "p1";
                return !(
                  rosters[opp].some((agent) => agent.id === a.id) &&
                  !ownedByCurrentPlayer
                );
              }
              const baseUnavailable = sharedPool
                ? ownedByCurrentPlayer
                : rosters.p1.some((agent) => agent.id === a.id) ||
                  rosters.p2.some((agent) => agent.id === a.id);
              if (baseUnavailable) return true;
              if (currentRestriction) {
                if (currentRestriction.kind === "a-rank" && a.s_rank)
                  return true;
                if (
                  currentRestriction.kind === "specialty" &&
                  !currentRestriction.specialties?.includes(a.specialty)
                )
                  return true;
              }
              return false;
            }}
            selection={(a) => {
              if (a.id === selectedAgent?.id)
                return pickPlayer === "p2" ? "selected-p2" : "selected-p1";
              const inP1 = rosters.p1.some((agent) => agent.id === a.id);
              const inP2 = rosters.p2.some((agent) => agent.id === a.id);
              if (inP1 && inP2) return "mirror";
              if (inP1) return "p1";
              if (inP2) return "p2";
              return "none";
            }}
            onClick={onAgentSelect}
            onConfirm={(a) => {
              onDraft(a);
              onAgentSelect(null);
            }}
            confirmLabel="PICK"
          />
        </Card>
      ) : null}
    </div>
  );
}

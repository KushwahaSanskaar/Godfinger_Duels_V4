import { useEffect, useState } from "react";
import type { GameEvent } from "../types";
import { ArrowIcon } from "./Icons";
import { Wipe } from "../Components/Wipe";

type WipeState = "idle" | "entering" | "visible" | "leaving";

interface EventOverlayProps {
  event: GameEvent | null;
  onAcknowledge: () => void;
}

export function EventOverlay({ event, onAcknowledge }: EventOverlayProps) {
  const [wipeState, setWipeState] = useState<WipeState>("idle");

  const [displayedEvent, setDisplayedEvent] = useState<GameEvent | null>(null);

  useEffect(() => {
    if (!event) return;

    setWipeState("entering");

    const showContent = setTimeout(() => {
      setDisplayedEvent(event);
    }, 385);

    const showVisible = setTimeout(() => {
      setWipeState("visible");
    }, 1100);

    return () => {
      clearTimeout(showContent);
      clearTimeout(showVisible);
    };
  }, [event]);

  const handleAcknowledge = () => {
    if (wipeState !== "visible") return;
    setWipeState("leaving");

    setTimeout(() => setDisplayedEvent(null), 385);

    setTimeout(() => {
      setWipeState("idle");
      onAcknowledge();
    }, 1100);
  };

  if (wipeState === "idle" && !displayedEvent) {
    return null;
  }

  return (
    <div
      className={`relative w-full overflow-hidden ${displayedEvent ? "bg-ink" : ""}`}
      style={{ height: "37.503rem" }}
    >
      {/* EVENT CONTENT */}
      {displayedEvent && (
        <div
          className="relative z-10 flex h-full min-h-0 flex-col border-event"
          style={{ borderWidth: "round(0.25rem, 1px)" }}
        >
          {/* TOP BANNER */}
          <div
            className="shrink-0 border-b-2 border-event bg-event-plate text-center"
            style={{
              padding: "1.2rem 1.5rem",
            }}
          >
            <span
              className="text-trim font-pixel tracking-widest text-event"
              style={{ fontSize: "1.14rem" }}
            >
              ◆ DRAFT EVENT ◆
            </span>
          </div>

          {/* EVENT NAME */}
          <div
            className="flex min-h-0 shrink-0 flex-col items-center justify-center text-center"
            style={{
              gap: "1.56rem",
              padding: "3.038rem 2.004rem",
            }}
          >
            <h2
              className="text-trim font-pixel font-bold text-white leading-tight uppercase tracking-tighter break-words max-w-full"
              style={{ fontSize: "5.04rem" }}
            >
              {displayedEvent.title}
            </h2>

            <div
              className="bg-event"
              style={{
                width: "8.004rem",
                height: "0.336rem",
              }}
            />

            <span
              className="text-trim font-pixel tracking-widest text-event"
              style={{ fontSize: "1.14rem" }}
            >
              RULE MODIFIER
            </span>
          </div>

          {/* EVENT DESCRIPTION */}
          <div
            className="flex min-h-0 flex-1 flex-col items-center justify-center border-2 border-event/60 bg-[#24212A] text-center"
            style={{
              marginInline: "1.5rem",
              gap: "1.08rem",
              padding: "1.755rem",
            }}
          >
            <p
              className="text-trim font-sans font-bold text-white leading-relaxed break-words"
              style={{ fontSize: "1.68rem" }}
            >
              {displayedEvent.desc}
            </p>
          </div>

          {/* CONFIRM */}
          <div
            className="shrink-0"
            style={{ padding: "1.499rem" }}
          >
            {wipeState === "visible" ? (
              <button
                onClick={handleAcknowledge}
                className="text-trim flex w-full items-center justify-center gap-[0.6em] bg-event font-pixel font-bold tracking-widest text-[#0F0F1A] transition-colors hover:bg-event-hover"
                style={{
                  padding: "1.418rem 2.004rem",
                  fontSize: "1.32rem",
                }}
              >
                GOT IT <ArrowIcon />
              </button>
            ) : (
              <div style={{ height: "4.253rem" }} />
            )}
          </div>
        </div>
      )}
      {/* ENTRANCE ANIMATION */}
      {(wipeState === "entering" || wipeState === "leaving") && (
        <Wipe
          key={wipeState}
          tone="text-event"
          duration={1100}
          reverse={wipeState === "leaving"}
          label={wipeState === "entering" ? "◆ DRAFT EVENT ◆" : undefined}
        />
      )}
    </div>
  );
}
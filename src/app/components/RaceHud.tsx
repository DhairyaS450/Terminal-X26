// The race clock on stage: time and sentences since the first command.

import { useEffect, useState } from "react";
import { Icon } from "../icons";
import { clockText, raceElapsed, resetRace, showRace, startRace, stopRace } from "../race";
import { useApp } from "../store";

export function RaceHud() {
  const race = useApp((s) => s.race);
  const [, tick] = useState(0);

  useEffect(() => {
    if (!race.visible || race.phase !== "running") return;
    const t = window.setInterval(() => tick((n) => n + 1), 100);
    return () => window.clearInterval(t);
  }, [race.visible, race.phase]);

  if (!race.visible) return null;
  const running = race.phase === "running";
  return (
    <div
      className="hud"
      data-phase={race.phase}
      data-testid="race-hud"
      role="timer"
      aria-label="Race clock"
      title={race.phase === "ready" ? "Starts with your first sentence" : undefined}
    >
      <span className="hud-dot" aria-hidden="true" />
      <span className="hud-time" data-testid="race-time">
        {clockText(raceElapsed(race))}
      </span>
      <span className="hud-count" data-testid="race-count">
        <b>{race.sentences}</b> {race.sentences === 1 ? "sentence" : "sentences"}
      </span>
      <span className="hud-rule" />
      <button type="button" className="tool" aria-label={running ? "Stop the clock" : "Start the clock"} onClick={() => (running ? stopRace() : startRace())}>
        <Icon name={running ? "pause" : "play"} size={14} />
        <span className="tip" role="tooltip">
          {running ? "Stop" : race.phase === "ready" ? "Start now" : "Carry on"}
          <em>say "{running ? "stop the clock" : "start the clock"}"</em>
        </span>
      </button>
      <button type="button" className="tool" aria-label="Reset the clock" onClick={() => resetRace()}>
        <Icon name="reset" size={14} />
        <span className="tip" role="tooltip">
          Reset
          <em>say "reset the clock"</em>
        </span>
      </button>
      <button type="button" className="tool" aria-label="Hide the clock" onClick={() => showRace(false)}>
        <Icon name="close" size={12} />
        <span className="tip" role="tooltip">
          Hide
          <em>Ctrl Alt T</em>
        </span>
      </button>
    </div>
  );
}

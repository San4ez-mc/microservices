import React from "react";
import { AbsoluteFill, Video, useCurrentFrame, useVideoConfig, spring } from "remotion";

type Word = { word: string; start: number; end: number };
type Style = {
  fontFamily?: string;
  fontSize?: number;
  activeColor?: string;
  inactiveColor?: string;
  activeScale?: number;
  wordsPerLine?: number;
};

export const KaraokeSubtitles: React.FC<{ videoUrl: string; words: Word[]; style: Style }> = ({ videoUrl, words, style }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const timeSec = frame / fps;

  // active = word currently being spoken; anchor = most recent spoken word (keeps
  // the caption window stable during short gaps instead of jumping to the start).
  const activeIdx = words.findIndex((w) => timeSec >= w.start && timeSec < w.end);
  let spokenIdx = -1;
  for (let i = 0; i < words.length; i++) {
    if (timeSec >= words[i].start) spokenIdx = i;
    else break;
  }
  const anchor = activeIdx >= 0 ? activeIdx : spokenIdx;
  const perLine = style.wordsPerLine || 3;
  const windowStart = Math.max(0, anchor - 1);
  const visibleWords = words.slice(windowStart, windowStart + perLine);

  return (
    <AbsoluteFill style={{ backgroundColor: "black" }}>
      {videoUrl ? <Video src={videoUrl} /> : null}
      <AbsoluteFill style={{ justifyContent: "flex-end", alignItems: "center", padding: 60 }}>
        <div style={{ background: "rgba(0,0,0,0.45)", borderRadius: 16, padding: "14px 26px", textAlign: "center", maxWidth: "88%" }}>
          {visibleWords.map((w, i) => {
            const isActive = windowStart + i === activeIdx;
            const pulse = isActive
              ? spring({ frame, fps, from: 1, to: style.activeScale || 1.14, durationInFrames: 6 })
              : 1;
            return (
              <span
                key={`${w.word}-${windowStart + i}`}
                style={{
                  display: "inline-block",
                  margin: "0 6px",
                  color: isActive ? style.activeColor || "#FFDD57" : style.inactiveColor || "#FFFFFF",
                  fontFamily: style.fontFamily || "DejaVu Sans, sans-serif",
                  fontSize: (style.fontSize || 64) * pulse,
                  fontWeight: isActive ? 800 : 600,
                  textShadow: "0 2px 10px rgba(0,0,0,0.6)"
                }}
              >
                {w.word}
              </span>
            );
          })}
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

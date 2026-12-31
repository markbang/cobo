import { useId } from "react";

export const avatarArt = {
  charcoal: "#151619",
  cream: "#fff9ea",
  presets: {
    cos: {
      eyes: "#b36b00",
      enamel: "#ffc255",
      pin: <path d="M31 32L36 34L41 30L40 36L34 41L30 38Z" />,
    },
    pm: {
      eyes: "#1660c8",
      enamel: "#67d8ff",
      pin: (
        <>
          <rect x="23.5" y="6" width="10" height="3" rx="1.5" />
          <rect x="28.5" y="11" width="10" height="3" rx="1.5" />
          <rect x="33.5" y="16" width="8" height="3" rx="1.5" />
        </>
      ),
    },
    mint: {
      eyes: "#00836a",
      enamel: "#72e0ad",
      pin: <path d="M33 17Q24 16 27 5Q35 8 33 17ZM34 18Q34 9 41 11Q42 18 34 18Z" />,
    },
    plum: {
      eyes: "#963b92",
      enamel: "#f1a2e0",
      pin: (
        <path
          fillRule="evenodd"
          d="M33 8a3 3 0 1 1 4 4a3 3 0 1 1-4 4a3 3 0 1 1-4-4a3 3 0 1 1 4-4ZM31.5 12a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0"
        />
      ),
    },
    coral: {
      eyes: "#c64335",
      enamel: "#ff8777",
      pin: <path d="M33 10C37 4 45 11 33 19C21 11 29 4 33 10Z" />,
    },
    indigo: {
      eyes: "#5742bd",
      enamel: "#ada6ff",
      pin: <path d="M33 6A7 7 0 1 0 40 15A7 7 0 0 1 33 6Z" />,
    },
  },
};

type Preset = keyof typeof avatarArt.presets;

export function BotAvatar({ preset, size = 36 }: { preset: Preset; size?: number }) {
  const clip = useId();
  const { charcoal, cream, presets } = avatarArt;
  const { eyes, enamel, pin } = presets[preset];
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">
      <clipPath id={clip}>
        <circle cx="24" cy="24" r="22" />
      </clipPath>
      <circle
        cx="24"
        cy="24"
        r="23.5"
        stroke={`light-dark(${charcoal}, #8e8c85)`}
        fill={charcoal}
      />
      <g clipPath={`url(#${clip})`}>
        <g transform="rotate(20 21 26)">
          <path fill={cream} d="M-3 55V31C-3 4 38 4 38 31V55Z" />
          <ellipse cx="9" cy="33" rx="3.5" ry="2.2" fill="#ffc7b4" />
          <ellipse cx="32" cy="33" rx="3.5" ry="2.2" fill="#ffc7b4" />
          <rect x="11.5" y="19" width="4.6" height="13.8" rx="2.3" fill={eyes} />
          <rect x="24" y="19" width="4.6" height="13.8" rx="2.3" fill={eyes} />
        </g>
        <g
          fill={enamel}
          stroke={charcoal}
          strokeWidth="4"
          strokeLinejoin="round"
          paintOrder="stroke"
        >
          {pin}
        </g>
      </g>
    </svg>
  );
}

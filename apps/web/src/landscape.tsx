import { CoboMark } from "@cobo/ui";

export function Landscape() {
  return (
    <svg aria-hidden="true" viewBox="0 0 360 144" className="landscape">
      <defs>
        <pattern
          id="hatch"
          width="4"
          height="4"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(32)"
        >
          <path d="M0 0v4" stroke="currentColor" strokeWidth="1.4" />
        </pattern>
      </defs>
      <circle cx="218" cy="70" r="39" fill="var(--wing)" opacity=".32" />
      <g fill="none" stroke="var(--muted)" strokeWidth="1.2" strokeLinecap="round">
        <path d="M92 49q7 0 10 5 3-5 9-4m-40 12q5-1 7 2 0-4 6-5M254 25q4-2 8 1 1-5 6-6" />
      </g>
      <path
        d="M19 112Q68 107 103 92T168 93Q194 90 231 77T340 112Z"
        fill="var(--sage)"
        opacity=".13"
      />
      <path d="M40 112Q107 77 137 80T233 112Z" fill="url(#hatch)" opacity=".3" />
      <path
        d="M13 112Q45 101 79 99T173 112ZM129 112Q214 104 242 94T349 112Z"
        fill="var(--sage)"
        opacity=".33"
      />
      <path
        d="M2 112h355M110 121h103m-89 7h33m88-9h21"
        fill="none"
        stroke="var(--sage)"
        opacity=".52"
        strokeLinecap="round"
      />
      <g className="cobo-mark" transform="translate(139 11) rotate(-10 35 35)">
        <CoboMark size={69} />
      </g>
    </svg>
  );
}

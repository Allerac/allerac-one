'use client';

// ── Stapler SVG ───────────────────────────────────────────────────────────────
// Closed: grampeador isométrico Win95
// Open:   os dois braços formam o A do Allerac

export function StaplerSVG({ isOpen, pressed, hovered }: { isOpen: boolean; pressed: boolean; hovered: boolean }) {
  return (
    <svg viewBox="0 0 72 62" fill="none" xmlns="http://www.w3.org/2000/svg"
      style={{ width: 80, height: 68, display: 'block', filter: pressed ? 'brightness(0.85)' : undefined }}>

      {/* ── FECHADO — espelhado: hinge à esquerda, boca à direita ── */}
      <g style={{ opacity: isOpen ? 0 : 1, transition: 'opacity 0.22s ease' }}
         transform="scale(-1,1) translate(-72,0)">

        {/* Sombra */}
        <ellipse cx="32" cy="59" rx="28" ry="3" fill="rgba(0,0,0,0.22)"/>

        {/* BASE — topo (isométrico) */}
        <polygon points="4,34 58,34 64,28 10,28" fill="#d4d0cc"/>
        {/* BASE — frente */}
        <rect x="4" y="34" width="54" height="13" fill="#c0c0c0"/>
        {/* BASE — lado direito */}
        <polygon points="58,34 64,28 64,41 58,47" fill="#888"/>
        {/* BASE — contorno */}
        <polygon points="4,28 10,28 64,28 64,41 58,47 4,47"
          fill="none" stroke="#111" strokeWidth="1.5" strokeLinejoin="round"/>
        <line x1="4"  y1="34" x2="58" y2="34" stroke="#111" strokeWidth="1"/>
        <line x1="58" y1="34" x2="64" y2="28" stroke="#111" strokeWidth="1"/>
        {/* BASE — highlights */}
        <line x1="4"  y1="28" x2="64" y2="28" stroke="white" strokeWidth="1.5"/>
        <line x1="4"  y1="28" x2="4"  y2="47" stroke="white" strokeWidth="1.5"/>
        <line x1="4"  y1="47" x2="58" y2="47" stroke="#555"  strokeWidth="1"/>
        {/* Slot de agrafos */}
        <rect x="16" y="45" width="22" height="2" rx="1" fill="#777"/>
        <rect x="16" y="45" width="22" height="1" rx="1" fill="#aaa"/>

        {/* HINGE strip */}
        <rect x="4" y="28" width="54" height="6" fill="#a8a8a8"/>
        <line x1="4"  y1="28" x2="58" y2="28" stroke="white" strokeWidth="1"/>
        <line x1="4"  y1="34" x2="58" y2="34" stroke="#666"  strokeWidth="1"/>
        <rect x="4" y="28" width="54" height="6" fill="none" stroke="#111" strokeWidth="1"/>
        {/* Rebites laterais */}
        <circle cx="12" cy="31" r="2.5" fill="#707070" stroke="#444" strokeWidth="0.5"/>
        <circle cx="12" cy="30.4" r="0.8" fill="#bbb"/>
        <circle cx="50" cy="31" r="2.5" fill="#707070" stroke="#444" strokeWidth="0.5"/>
        <circle cx="50" cy="30.4" r="0.8" fill="#bbb"/>
        {/* Hinge pivot — círculo indigo no fundo direito (igual ao estado aberto) */}
        <circle cx="62" cy="31" r="5" fill="#4338ca" stroke="#111" strokeWidth="1.5"/>
        <circle cx="61" cy="30" r="1.6" fill="white" opacity="0.65"/>

        {/* BRAÇO SUPERIOR — topo */}
        <polygon points="6,14 58,14 64,8 12,8" fill="#dddad5"/>
        {/* BRAÇO — frente */}
        <rect x="6" y="14" width="52" height="14" fill="#cacaca"/>
        {/* BRAÇO — lado direito */}
        <polygon points="58,14 64,8 64,22 58,28" fill="#909090"/>
        {/* BRAÇO — contorno */}
        <polygon points="6,8 12,8 64,8 64,22 58,28 6,28"
          fill="none" stroke="#111" strokeWidth="1.5" strokeLinejoin="round"/>
        <line x1="6"  y1="14" x2="58" y2="14" stroke="#111" strokeWidth="1"/>
        <line x1="58" y1="14" x2="64" y2="8"  stroke="#111" strokeWidth="1"/>
        {/* BRAÇO — highlights */}
        <line x1="6"  y1="8"  x2="64" y2="8"  stroke="white" strokeWidth="1.5"/>
        <line x1="6"  y1="8"  x2="6"  y2="28" stroke="white" strokeWidth="1.5"/>
        <line x1="6"  y1="28" x2="58" y2="28" stroke="#555"  strokeWidth="1"/>
        <line x1="58" y1="28" x2="64" y2="22" stroke="#555"  strokeWidth="1"/>
        {/* Label bump */}
        <rect x="20" y="12" width="24" height="4" rx="1" fill="#b8b8b8" stroke="#999" strokeWidth="0.5"/>

        {/* ── Olhos na face frontal do braço superior ── */}
        <g className="clippy-blink">
          <circle cx="20" cy="21" r="3.5" fill="white" stroke="#33333355" strokeWidth="0.5"/>
          <circle cx="20" cy="21" r="2.2" fill="#1a1066"/>
          <circle cx="18.8" cy="19.8" r="0.9" fill="white"/>
        </g>
        <g className="clippy-blink">
          <circle cx="44" cy="21" r="3.5" fill="white" stroke="#33333355" strokeWidth="0.5"/>
          <circle cx="44" cy="21" r="2.2" fill="#1a1066"/>
          <circle cx="42.8" cy="19.8" r="0.9" fill="white"/>
        </g>
        {/* Boca — na base, um pouco acima do centro */}
        <path d={hovered ? "M 14,38 Q 32,44 50,38" : "M 18,38 Q 32,43 46,38"}
          stroke="#55555599" strokeWidth="1.4" strokeLinecap="round" fill="none"/>
      </g>

      {/* ── ABERTO — forma o A do Allerac ───────────────────── */}
      <g style={{ opacity: isOpen ? 1 : 0, transition: 'opacity 0.22s ease' }}>

        {/* Braço esquerdo */}
        <polygon points="4,60 16,60 38,4 30,4" fill="#c8c8c8"/>
        <polygon points="4,60 7,60 32,4 30,4"   fill="#e2e0dc"/>
        <polygon points="13,60 16,60 38,4 35,4"  fill="#909090"/>
        <polygon points="4,60 16,60 38,4 30,4"
          fill="none" stroke="#111" strokeWidth="1.5" strokeLinejoin="round"/>
        <line x1="4"  y1="60" x2="30" y2="4" stroke="white" strokeWidth="1"/>
        <line x1="16" y1="60" x2="38" y2="4" stroke="#555"  strokeWidth="1"/>

        {/* Braço direito */}
        <polygon points="34,4 42,4 68,60 56,60" fill="#c8c8c8"/>
        <polygon points="34,4 37,4 62,60 56,60"  fill="#e2e0dc"/>
        <polygon points="39,4 42,4 68,60 65,60"  fill="#909090"/>
        <polygon points="34,4 42,4 68,60 56,60"
          fill="none" stroke="#111" strokeWidth="1.5" strokeLinejoin="round"/>
        <line x1="34" y1="4"  x2="56" y2="60" stroke="white" strokeWidth="1"/>
        <line x1="42" y1="4"  x2="68" y2="60" stroke="#555"  strokeWidth="1"/>

        {/* Hinge — ponto no topo */}
        <circle cx="36" cy="8" r="6" fill="#4338ca" stroke="#111" strokeWidth="1.5"/>
        <circle cx="35" cy="7" r="2"  fill="white" opacity="0.65"/>

        {/* ── Olhos — mais próximos e acima ── */}
        <g className="clippy-blink">
          <circle cx="27" cy="24" r="4.5" fill="white" stroke="#33333355" strokeWidth="0.5"/>
          <circle cx="27" cy="24" r="2.8" fill="#1a1066"/>
          <circle cx="25.5" cy="22.5" r="1.1" fill="white"/>
        </g>
        <g className="clippy-blink">
          <circle cx="45" cy="24" r="4.5" fill="white" stroke="#33333355" strokeWidth="0.5"/>
          <circle cx="45" cy="24" r="2.8" fill="#1a1066"/>
          <circle cx="43.5" cy="22.5" r="1.1" fill="white"/>
        </g>
        {/* Boca — sorriso */}
        <path d="M 18,41 Q 36,50 54,41"
          stroke="white" strokeWidth="2.5" strokeLinecap="round" fill="none"/>
        <path d="M 18,41 Q 36,50 54,41"
          stroke="#1a1066" strokeWidth="1" strokeLinecap="round" fill="none" opacity="0.4"/>
      </g>

    </svg>
  );
}

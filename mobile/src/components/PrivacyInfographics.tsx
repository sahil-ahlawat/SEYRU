import React from 'react';
import Svg, {
  Circle,
  Defs,
  G,
  Line,
  LinearGradient,
  Path,
  RadialGradient,
  Rect,
  Stop,
} from 'react-native-svg';
import { tokens } from '../theme/tokens';

const M = tokens.colors.mint;
const MB = tokens.colors.mintBorder;
const MS = tokens.colors.mintSubtle;
const S = tokens.colors.surface;
const R = tokens.colors.raised;
const W = tokens.colors.warning;
const T = tokens.colors.text;

function HaloDefs({ id = 'halo' }: { id?: string }) {
  return (
    <Defs>
      <RadialGradient id={id} cx="50%" cy="50%" r="50%">
        <Stop offset="0%" stopColor={M} stopOpacity="0.22" />
        <Stop offset="65%" stopColor={MS} stopOpacity="0.16" />
        <Stop offset="100%" stopColor={tokens.colors.ink} stopOpacity="0" />
      </RadialGradient>
      <LinearGradient id={`${id}L`} x1="0%" y1="0%" x2="100%" y2="100%">
        <Stop offset="0%" stopColor={M} stopOpacity="1" />
        <Stop offset="100%" stopColor={MB} stopOpacity="0.9" />
      </LinearGradient>
    </Defs>
  );
}

/** 1. End-to-End Encrypted, Zero Cloud Trace */
export function EndToEndGraphic({ size = 220 }: { size?: number }): React.JSX.Element {
  return (
    <Svg width={size} height={size} viewBox="0 0 220 220">
      <HaloDefs id="e2e" />
      <Circle cx="110" cy="110" r="102" fill="url(#e2e)" />
      <Circle cx="110" cy="110" r="78" stroke={MB} strokeWidth="1" strokeDasharray="4 6" fill="none" />
      {/* Dashed cloud crossed out above */}
      <Path
        d="M84 58 C84 48 94 42 103 44 C108 36 122 36 127 45 C136 45 142 52 140 60 C139 65 135 67 130 67 H92 C87 67 84 63 84 58Z"
        stroke={R}
        strokeWidth="2"
        strokeDasharray="4 3"
        fill={S}
        opacity="0.7"
      />
      <Line x1="88" y1="68" x2="136" y2="38" stroke={W} strokeWidth="2.5" strokeLinecap="round" />
      {/* Encrypted tunnel */}
      <Line x1="66" y1="122" x2="154" y2="122" stroke={M} strokeWidth="3" strokeDasharray="5 5" strokeLinecap="round" />
      {/* Left phone */}
      <Rect x="30" y="92" width="42" height="64" rx="9" fill={S} stroke={MB} strokeWidth="2" />
      <Rect x="37" y="102" width="28" height="36" rx="4" fill={MS} />
      <Circle cx="51" cy="147" r="2.5" fill={M} />
      {/* Right phone */}
      <Rect x="148" y="92" width="42" height="64" rx="9" fill={S} stroke={MB} strokeWidth="2" />
      <Rect x="155" y="102" width="28" height="36" rx="4" fill={MS} />
      <Circle cx="169" cy="147" r="2.5" fill={M} />
      {/* Center padlock */}
      <Circle cx="110" cy="122" r="24" fill={tokens.colors.ink} stroke={M} strokeWidth="2.2" />
      <Path d="M102 121 V115 C102 109.5 118 109.5 118 115 V121" stroke={M} strokeWidth="2.5" strokeLinecap="round" fill="none" />
      <Rect x="98" y="120" width="24" height="17" rx="4" fill={M} />
      <Circle cx="110" cy="128" r="2.5" fill={tokens.colors.ink} />
    </Svg>
  );
}

/** 2. Face-Lock Privacy Guard + 30s Buffer */
export function FaceGuardGraphic({ size = 220 }: { size?: number }): React.JSX.Element {
  return (
    <Svg width={size} height={size} viewBox="0 0 220 220">
      <HaloDefs id="fg" />
      <Circle cx="110" cy="110" r="102" fill="url(#fg)" />
      {/* 30s grace arc */}
      <Circle cx="110" cy="110" r="76" stroke={R} strokeWidth="4" fill="none" />
      <Path
        d="M110 34 A76 76 0 1 1 48 154"
        stroke="url(#fgL)"
        strokeWidth="4.5"
        strokeLinecap="round"
        fill="none"
      />
      {/* Corner scanner brackets */}
      <Path d="M68 84 V70 H82" stroke={M} strokeWidth="3" strokeLinecap="round" fill="none" />
      <Path d="M138 70 H152 V84" stroke={M} strokeWidth="3" strokeLinecap="round" fill="none" />
      <Path d="M68 136 V150 H82" stroke={M} strokeWidth="3" strokeLinecap="round" fill="none" />
      <Path d="M138 150 H152 V136" stroke={M} strokeWidth="3" strokeLinecap="round" fill="none" />
      {/* Single viewer silhouette */}
      <Circle cx="110" cy="96" r="18" fill={MS} stroke={M} strokeWidth="2.4" />
      <Path
        d="M78 144 C78 126 92 118 110 118 C128 118 142 126 142 144"
        fill={MS}
        stroke={M}
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      {/* Check badge */}
      <Circle cx="152" cy="154" r="16" fill={M} />
      <Path d="M145 154 L150 159 L159 149" stroke={tokens.colors.ink} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" fill="none" />
    </Svg>
  );
}

/** 3. Capture & Screen Shield */
export function ScreenShieldGraphic({ size = 220 }: { size?: number }): React.JSX.Element {
  return (
    <Svg width={size} height={size} viewBox="0 0 220 220">
      <HaloDefs id="ss" />
      <Circle cx="110" cy="110" r="102" fill="url(#ss)" />
      {/* Phone body */}
      <Rect x="64" y="38" width="92" height="144" rx="18" fill={S} stroke={MB} strokeWidth="2.2" />
      <Rect x="74" y="54" width="72" height="106" rx="8" fill={tokens.colors.ink} stroke={R} strokeWidth="1.2" />
      <Line x1="96" y1="46" x2="124" y2="46" stroke={R} strokeWidth="3" strokeLinecap="round" />
      {/* Shield centered */}
      <Path
        d="M110 72 L134 82 V106 C134 124 123 137 110 143 C97 137 86 124 86 106 V82 Z"
        fill={MS}
        stroke={M}
        strokeWidth="2.5"
        strokeLinejoin="round"
      />
      {/* Eye slashed */}
      <Path d="M95 107 C99 99 104 96 110 96 C116 96 121 99 125 107 C121 115 116 118 110 118 C104 118 99 115 95 107 Z" stroke={T} strokeWidth="2" fill="none" />
      <Circle cx="110" cy="107" r="4.5" fill={M} />
      <Line x1="96" y1="120" x2="124" y2="94" stroke={W} strokeWidth="2.5" strokeLinecap="round" />
      <Circle cx="110" cy="171" r="3" fill={MB} />
    </Svg>
  );
}

/** 4. Encrypted Call Relay */
export function RelayCallGraphic({ size = 220 }: { size?: number }): React.JSX.Element {
  return (
    <Svg width={size} height={size} viewBox="0 0 220 220">
      <HaloDefs id="rc" />
      <Circle cx="110" cy="110" r="102" fill="url(#rc)" />
      {/* Curved relay path */}
      <Path d="M44 134 Q110 42 176 134" stroke={M} strokeWidth="2.5" strokeDasharray="5 5" fill="none" />
      <Path d="M44 134 H176" stroke={R} strokeWidth="1.5" strokeDasharray="3 6" fill="none" />
      {/* Left node */}
      <Circle cx="44" cy="134" r="20" fill={S} stroke={MB} strokeWidth="2" />
      <Circle cx="44" cy="134" r="7" fill={M} />
      {/* Right node */}
      <Circle cx="176" cy="134" r="20" fill={S} stroke={MB} strokeWidth="2" />
      <Circle cx="176" cy="134" r="7" fill={M} />
      {/* Top relay shield */}
      <Circle cx="110" cy="78" r="28" fill={MS} stroke={M} strokeWidth="2.5" />
      <Path
        d="M110 61 L124 67 V79 C124 89 118 96 110 99 C102 96 96 89 96 79 V67 Z"
        fill={tokens.colors.ink}
        stroke={M}
        strokeWidth="2"
      />
      <Circle cx="110" cy="79" r="3.5" fill={M} />
    </Svg>
  );
}

/** 5. Hardware Key Vault */
export function HardwareVaultGraphic({ size = 220 }: { size?: number }): React.JSX.Element {
  return (
    <Svg width={size} height={size} viewBox="0 0 220 220">
      <HaloDefs id="hv" />
      <Circle cx="110" cy="110" r="102" fill="url(#hv)" />
      {/* Chip pins */}
      {[82, 100, 118, 136].map((p) => (
        <G key={p}>
          <Line x1={p} y1="48" x2={p} y2="66" stroke={MB} strokeWidth="3" strokeLinecap="round" />
          <Line x1={p} y1="154" x2={p} y2="172" stroke={MB} strokeWidth="3" strokeLinecap="round" />
          <Line x1="48" y1={p} x2="66" y2={p} stroke={MB} strokeWidth="3" strokeLinecap="round" />
          <Line x1="154" y1={p} x2="172" y2={p} stroke={MB} strokeWidth="3" strokeLinecap="round" />
        </G>
      ))}
      <Rect x="64" y="64" width="92" height="92" rx="18" fill={S} stroke={M} strokeWidth="2.5" />
      <Rect x="78" y="78" width="64" height="64" rx="12" fill={MS} stroke={MB} strokeWidth="1.5" />
      <Path d="M100 109 V101 C100 94 120 94 120 101 V109" stroke={M} strokeWidth="3" strokeLinecap="round" fill="none" />
      <Rect x="94" y="108" width="32" height="22" rx="5" fill={M} />
      <Circle cx="110" cy="119" r="3" fill={tokens.colors.ink} />
    </Svg>
  );
}

/** 6. View-Once & Auto-Clear */
export function AutoClearGraphic({ size = 220 }: { size?: number }): React.JSX.Element {
  return (
    <Svg width={size} height={size} viewBox="0 0 220 220">
      <HaloDefs id="ac" />
      <Circle cx="110" cy="110" r="102" fill="url(#ac)" />
      <Circle cx="110" cy="110" r="74" stroke={R} strokeWidth="3.5" fill="none" />
      <Path d="M110 36 A74 74 0 1 1 38 128" stroke={M} strokeWidth="4" strokeLinecap="round" fill="none" />
      {/* Fading message bars */}
      <Rect x="66" y="78" width="88" height="22" rx="11" fill={M} opacity="0.95" />
      <Rect x="66" y="108" width="68" height="18" rx="9" fill={MB} opacity="0.65" />
      <Rect x="66" y="134" width="46" height="14" rx="7" fill={MS} stroke={MB} strokeWidth="1" opacity="0.5" />
      {/* Spark / dissolve dots */}
      <Circle cx="148" cy="116" r="4" fill={M} opacity="0.7" />
      <Circle cx="160" cy="126" r="2.5" fill={M} opacity="0.45" />
      <Circle cx="132" cy="142" r="3" fill={W} opacity="0.8" />
    </Svg>
  );
}

/** Permission 1: Biometric Fingerprint */
export function PermBiometricGraphic({ size = 200 }: { size?: number }): React.JSX.Element {
  return (
    <Svg width={size} height={size} viewBox="0 0 200 200">
      <HaloDefs id="pb" />
      <Circle cx="100" cy="100" r="94" fill="url(#pb)" />
      <Circle cx="100" cy="100" r="66" fill={S} stroke={MB} strokeWidth="2" />
      <Path d="M68 106 C68 82 82 68 100 68 C118 68 132 82 132 106" stroke={MB} strokeWidth="3.5" strokeLinecap="round" fill="none" />
      <Path d="M78 112 C78 90 88 80 100 80 C112 80 122 90 122 112 C122 124 120 132 116 138" stroke={M} strokeWidth="3.5" strokeLinecap="round" fill="none" />
      <Path d="M89 114 C89 99 94 92 100 92 C106 92 111 99 111 114 C111 126 106 136 98 142" stroke={M} strokeWidth="3.5" strokeLinecap="round" fill="none" />
      <Path d="M100 106 V122 C100 128 96 134 90 138" stroke={T} strokeWidth="3.5" strokeLinecap="round" fill="none" />
      <Path d="M76 126 C77 120 78 116 78 112" stroke={MB} strokeWidth="3.5" strokeLinecap="round" fill="none" />
    </Svg>
  );
}

/** Permission 2: On-Device Camera */
export function PermCameraGraphic({ size = 200 }: { size?: number }): React.JSX.Element {
  return (
    <Svg width={size} height={size} viewBox="0 0 200 200">
      <HaloDefs id="pc" />
      <Circle cx="100" cy="100" r="94" fill="url(#pc)" />
      <Circle cx="100" cy="100" r="66" fill={S} stroke={MB} strokeWidth="2" />
      <Path d="M62 84 C62 78 66 74 72 74 H82 L88 64 H112 L118 74 H128 C134 74 138 78 138 84 V124 C138 130 134 134 128 134 H72 C66 134 62 130 62 124 Z" fill={MS} stroke={M} strokeWidth="2.5" strokeLinejoin="round" />
      <Circle cx="100" cy="104" r="20" fill={tokens.colors.ink} stroke={M} strokeWidth="2.5" />
      <Circle cx="100" cy="104" r="8" fill={M} />
      {/* Tiny on-device badge */}
      <Circle cx="136" cy="136" r="16" fill={M} />
      <Path d="M129 136 L134 141 L143 131" stroke={tokens.colors.ink} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" fill="none" />
    </Svg>
  );
}

/** Permission 3: Microphone */
export function PermMicGraphic({ size = 200 }: { size?: number }): React.JSX.Element {
  return (
    <Svg width={size} height={size} viewBox="0 0 200 200">
      <HaloDefs id="pm" />
      <Circle cx="100" cy="100" r="94" fill="url(#pm)" />
      <Circle cx="100" cy="100" r="66" fill={S} stroke={MB} strokeWidth="2" />
      {/* Sound bars */}
      <Line x1="56" y1="88" x2="56" y2="112" stroke={MB} strokeWidth="4" strokeLinecap="round" />
      <Line x1="68" y1="78" x2="68" y2="122" stroke={M} strokeWidth="4" strokeLinecap="round" />
      <Line x1="132" y1="78" x2="132" y2="122" stroke={M} strokeWidth="4" strokeLinecap="round" />
      <Line x1="144" y1="88" x2="144" y2="112" stroke={MB} strokeWidth="4" strokeLinecap="round" />
      {/* Mic capsule */}
      <Rect x="86" y="64" width="28" height="48" rx="14" fill={M} />
      <Path d="M76 98 C76 114 87 124 100 124 C113 124 124 114 124 98" stroke={T} strokeWidth="3" strokeLinecap="round" fill="none" />
      <Line x1="100" y1="124" x2="100" y2="138" stroke={T} strokeWidth="3" strokeLinecap="round" />
      <Line x1="86" y1="138" x2="114" y2="138" stroke={T} strokeWidth="3" strokeLinecap="round" />
    </Svg>
  );
}

/** Permission 4: Silent Notifications */
export function PermNotifyGraphic({ size = 200 }: { size?: number }): React.JSX.Element {
  return (
    <Svg width={size} height={size} viewBox="0 0 200 200">
      <HaloDefs id="pn" />
      <Circle cx="100" cy="100" r="94" fill="url(#pn)" />
      <Circle cx="100" cy="100" r="66" fill={S} stroke={MB} strokeWidth="2" />
      <Path
        d="M100 62 C82 62 72 75 72 93 V112 L62 124 H138 L128 112 V93 C128 75 118 62 100 62 Z"
        fill={MS}
        stroke={M}
        strokeWidth="2.5"
        strokeLinejoin="round"
      />
      <Path d="M89 124 C89 131 94 136 100 136 C106 136 111 131 111 124" stroke={M} strokeWidth="2.5" fill="none" />
      {/* Silent private dot */}
      <Circle cx="128" cy="72" r="10" fill={M} stroke={tokens.colors.ink} strokeWidth="3" />
    </Svg>
  );
}

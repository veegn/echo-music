import React, { memo, useEffect, useMemo, useRef } from 'react';

interface MusicLightParticlesProps {
  variant: 'background' | 'stage';
  active: boolean;
  isPlaying: boolean;
  seedKey?: string;
  audioRef?: React.RefObject<HTMLAudioElement | null>;
  audioSrc?: string;
  subscribeTime: (listener: (time: number) => void) => () => void;
  className?: string;
}

interface PaletteColor {
  rgb: string;
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  baseRadius: number;
  baseAlpha: number;
  phase: number;
  twinkleSpeed: number;
  colorIdx: number;
  orbitRadius: number;
  orbitAngle: number;
  orbitSpeed: number;
  depth: number;
}

interface GlowHalo {
  nx: number;
  ny: number;
  radiusRatio: number;
  colorIdx: number;
  phase: number;
  driftX: number;
  driftY: number;
  baseAlpha: number;
}

interface SpectrumSample {
  bass: number;
  shimmer: number;
}

interface SharedSpectrumAnalyzer {
  ctx: AudioContext;
  analyser: AnalyserNode;
  bins: Uint8Array<ArrayBuffer>;
  sourceNode: MediaStreamAudioSourceNode | null;
  boundAudio: HTMLAudioElement | null;
  boundSrc: string;
  failedSrc: string;
}

const PALETTE: PaletteColor[] = [
  { rgb: '16, 185, 129' },  // md-primary emerald
  { rgb: '52, 211, 153' },  // md-secondary mint
  { rgb: '99, 102, 241' },  // ambient indigo
  { rgb: '96, 165, 250' },  // md-tertiary sky
];

const FRAME_INTERVAL_MS = 1000 / 30;
let sharedSpectrum: SharedSpectrumAnalyzer | null = null;

function isSameOriginAudioSrc(src?: string): boolean {
  if (!src) return false;
  if (src.startsWith('/api/')) return true;
  if (typeof window !== 'undefined' && src.startsWith(`${window.location.origin}/api/`)) {
    return true;
  }
  return false;
}

function disconnectSpectrumSource(): void {
  if (!sharedSpectrum) return;
  if (sharedSpectrum.sourceNode) {
    try {
      sharedSpectrum.sourceNode.disconnect();
    } catch {
      // ignore
    }
    sharedSpectrum.sourceNode = null;
  }
  sharedSpectrum.boundAudio = null;
  sharedSpectrum.boundSrc = '';
}

function suspendSharedSpectrum(): void {
  if (sharedSpectrum && sharedSpectrum.ctx.state === 'running') {
    void sharedSpectrum.ctx.suspend().catch(() => {});
  }
}

/**
 * Safely samples real FFT bass & shimmer on same-origin audio streams via captureStream()
 * without using createMediaElementSource (so cross-origin QQ CDN streams are never muted).
 */
function sampleRealAudioSpectrum(
  audioEl: HTMLAudioElement | null | undefined,
  audioSrc?: string,
): SpectrumSample | null {
  if (!audioEl || audioEl.paused || !isSameOriginAudioSrc(audioSrc)) {
    disconnectSpectrumSource();
    return null;
  }

  const captureFn: (() => MediaStream) | undefined =
    (audioEl as any).captureStream || (audioEl as any).mozCaptureStream;
  if (typeof captureFn !== 'function') {
    return null;
  }

  const AudioContextCtor =
    typeof window !== 'undefined'
      ? window.AudioContext || (window as any).webkitAudioContext
      : undefined;
  if (!AudioContextCtor) {
    return null;
  }

  const targetSrc = audioSrc || audioEl.currentSrc || '';
  if (sharedSpectrum?.failedSrc === targetSrc) {
    return null;
  }

  try {
    if (!sharedSpectrum) {
      const ctx = new AudioContextCtor();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.76;
      sharedSpectrum = {
        ctx,
        analyser,
        bins: new Uint8Array(analyser.frequencyBinCount),
        sourceNode: null,
        boundAudio: null,
        boundSrc: '',
        failedSrc: '',
      };
    }

    if (sharedSpectrum.ctx.state === 'suspended') {
      void sharedSpectrum.ctx.resume().catch(() => {});
    }

    if (sharedSpectrum.boundAudio !== audioEl || sharedSpectrum.boundSrc !== targetSrc) {
      disconnectSpectrumSource();
      const mediaStream = captureFn.call(audioEl);
      if (mediaStream.getAudioTracks().length === 0) {
        return null;
      }
      const sourceNode = sharedSpectrum.ctx.createMediaStreamSource(mediaStream);
      sourceNode.connect(sharedSpectrum.analyser);
      sharedSpectrum.sourceNode = sourceNode;
      sharedSpectrum.boundAudio = audioEl;
      sharedSpectrum.boundSrc = targetSrc;
    }

    sharedSpectrum.analyser.getByteFrequencyData(sharedSpectrum.bins);
    const bins = sharedSpectrum.bins;

    let bassSum = 0;
    for (let i = 1; i <= 5; i += 1) {
      bassSum += bins[i] || 0;
    }
    let shimmerSum = 0;
    for (let i = 12; i <= 35; i += 1) {
      shimmerSum += bins[i] || 0;
    }

    if (bassSum + shimmerSum < 8) {
      return null;
    }

    return {
      bass: Math.min(1, bassSum / (5 * 225)),
      shimmer: Math.min(1, shimmerSum / (24 * 185)),
    };
  } catch {
    if (sharedSpectrum) {
      sharedSpectrum.failedSrc = targetSrc;
    }
    disconnectSpectrumSource();
    return null;
  }
}

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function createPrng(seed: number): () => number {
  let state = seed || 1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createGlowSprite(rgb: string): HTMLCanvasElement {
  const size = 64;
  const offscreen = document.createElement('canvas');
  offscreen.width = size;
  offscreen.height = size;
  const ctx = offscreen.getContext('2d');
  if (ctx) {
    const center = size / 2;
    const grad = ctx.createRadialGradient(center, center, 0, center, center, center);
    grad.addColorStop(0, `rgba(${rgb}, 0.95)`);
    grad.addColorStop(0.28, `rgba(${rgb}, 0.45)`);
    grad.addColorStop(0.65, `rgba(${rgb}, 0.12)`);
    grad.addColorStop(1, `rgba(${rgb}, 0)`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  return offscreen;
}

function buildParticles(
  variant: 'background' | 'stage',
  width: number,
  height: number,
  rand: () => number,
): Particle[] {
  const count = variant === 'stage' ? 40 : 24;
  const particles: Particle[] = [];
  const minDim = Math.max(180, Math.min(width, height));

  for (let i = 0; i < count; i += 1) {
    const depth = 0.45 + rand() * 0.85;
    const isOrbit = variant === 'stage' && i < Math.floor(count * 0.55);
    const orbitRadius = isOrbit ? minDim * (0.11 + rand() * 0.34) : 0;
    const orbitAngle = rand() * Math.PI * 2;
    particles.push({
      x: rand() * Math.max(width, 1),
      y: rand() * Math.max(height, 1),
      vx: (rand() - 0.5) * (variant === 'stage' ? 14 : 10) * depth,
      vy: -(6 + rand() * (variant === 'stage' ? 20 : 14)) * depth,
      baseRadius:
        variant === 'stage'
          ? 7 + rand() * 24 * depth
          : 8 + rand() * 26 * depth,
      baseAlpha:
        variant === 'stage'
          ? 0.16 + rand() * 0.36
          : 0.10 + rand() * 0.22,
      phase: rand() * Math.PI * 2,
      twinkleSpeed: 1.2 + rand() * 2.2,
      colorIdx: Math.floor(rand() * PALETTE.length),
      orbitRadius,
      orbitAngle,
      orbitSpeed: (rand() > 0.5 ? 1 : -1) * (0.18 + rand() * 0.34),
      depth,
    });
  }
  return particles;
}

function buildHalos(variant: 'background' | 'stage', rand: () => number): GlowHalo[] {
  if (variant === 'stage') {
    return [
      { nx: 0.5, ny: 0.46, radiusRatio: 0.44, colorIdx: 0, phase: rand() * 6, driftX: 0.04, driftY: 0.03, baseAlpha: 0.22 },
      { nx: 0.44, ny: 0.52, radiusRatio: 0.36, colorIdx: 2, phase: rand() * 6, driftX: 0.06, driftY: 0.04, baseAlpha: 0.18 },
      { nx: 0.57, ny: 0.42, radiusRatio: 0.30, colorIdx: 3, phase: rand() * 6, driftX: 0.05, driftY: 0.05, baseAlpha: 0.14 },
    ];
  }
  return [
    { nx: 0.28, ny: 0.35, radiusRatio: 0.42, colorIdx: 0, phase: rand() * 6, driftX: 0.06, driftY: 0.04, baseAlpha: 0.13 },
    { nx: 0.72, ny: 0.62, radiusRatio: 0.44, colorIdx: 2, phase: rand() * 6, driftX: 0.05, driftY: 0.06, baseAlpha: 0.12 },
    { nx: 0.54, ny: 0.26, radiusRatio: 0.34, colorIdx: 3, phase: rand() * 6, driftX: 0.04, driftY: 0.05, baseAlpha: 0.08 },
  ];
}

const MusicLightParticles = memo(function MusicLightParticles({
  variant,
  active,
  isPlaying,
  seedKey = 'idle',
  audioRef,
  audioSrc,
  subscribeTime,
  className = '',
}: MusicLightParticlesProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const musicTimeRef = useRef(0);
  const isPlayingRef = useRef(isPlaying);
  const activeRef = useRef(active);
  const audioSrcRef = useRef(audioSrc);
  const energyRef = useRef(isPlaying ? 0.45 : 0.08);
  const particlesRef = useRef<Particle[]>([]);
  const halosRef = useRef<GlowHalo[]>([]);
  const spritesRef = useRef<HTMLCanvasElement[] | null>(null);
  const sizeRef = useRef({ width: 0, height: 0, dpr: 1 });
  const startLoopRef = useRef<(() => void) | null>(null);

  const grooveSignature = useMemo(() => {
    const hash = hashString(seedKey || 'idle');
    const bpm = 96 + (hash % 32); // 96..127 BPM
    return {
      seed: hash,
      beatOmega: (bpm / 60) * Math.PI,
      phaseOffset: ((hash >>> 8) % 360) * (Math.PI / 180),
    };
  }, [seedKey]);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
    activeRef.current = active;
    audioSrcRef.current = audioSrc;
    if (!isPlaying) {
      suspendSharedSpectrum();
    }
    if (active && isPlaying) {
      startLoopRef.current?.();
    }
  }, [active, audioSrc, isPlaying]);

  useEffect(() => {
    return subscribeTime((time) => {
      musicTimeRef.current = time;
    });
  }, [subscribeTime]);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;

    if (!spritesRef.current) {
      spritesRef.current = PALETTE.map((c) => createGlowSprite(c.rgb));
    }

    const rand = createPrng(grooveSignature.seed);
    halosRef.current = buildHalos(variant, rand);

    const motionQuery = typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

    const resize = () => {
      const rect = container.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width));
      const height = Math.max(1, Math.round(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      sizeRef.current = { width, height, dpr };

      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;

      particlesRef.current = buildParticles(
        variant,
        width,
        height,
        createPrng(grooveSignature.seed ^ (variant === 'stage' ? 0x9e3779b9 : 0x85ebca6b)),
      );
    };

    const drawFrame = (dtSec: number, visualClockSec: number) => {
      const { width, height, dpr } = sizeRef.current;
      const sprites = spritesRef.current;
      if (!width || !height || !sprites) return;

      const playing = isPlayingRef.current;
      const musicTime = musicTimeRef.current;
      const { beatOmega, phaseOffset } = grooveSignature;

      // Prefer real FFT bass/shimmer on same-origin streams; fall back seamlessly to procedural groove
      const realSpectrum = playing
        ? sampleRealAudioSpectrum(audioRef?.current, audioSrcRef.current)
        : null;

      const proceduralBeat = Math.pow(0.5 + 0.5 * Math.sin(musicTime * beatOmega + phaseOffset), 3);
      const proceduralSub = 0.5 + 0.5 * Math.sin(musicTime * (beatOmega * 0.5) + phaseOffset * 0.7);
      const swell = 0.5 + 0.5 * Math.sin(musicTime * 0.55 + phaseOffset);

      const rawBeat = realSpectrum
        ? Math.pow(realSpectrum.bass, 1.45)
        : proceduralBeat;
      const shimmerBoost = realSpectrum ? realSpectrum.shimmer : proceduralSub * 0.5;

      const targetEnergy = playing
        ? realSpectrum
          ? 0.22 + rawBeat * 0.62 + shimmerBoost * 0.24
          : 0.30 + proceduralBeat * 0.50 + proceduralSub * 0.14 + swell * 0.06
        : 0.08;

      const smoothFactor = Math.min(1, dtSec * (playing ? (realSpectrum ? 11 : 7.5) : 3.2));
      energyRef.current += (targetEnergy - energyRef.current) * smoothFactor;
      const energy = energyRef.current;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.globalCompositeOperation = 'lighter';

      const baseDim = Math.max(width, height);
      const minDim = Math.min(width, height);

      // 1. Soft ambient light-and-shadow halos
      for (const halo of halosRef.current) {
        const sprite = sprites[halo.colorIdx];
        const driftScale = playing ? 1 : 0.25;
        const cx =
          width * halo.nx +
          Math.sin(visualClockSec * 0.35 + halo.phase) * width * halo.driftX * driftScale;
        const cy =
          height * halo.ny +
          Math.cos(visualClockSec * 0.28 + halo.phase) * height * halo.driftY * driftScale;
        const radius = baseDim * halo.radiusRatio * (0.90 + energy * 0.28);

        ctx.globalAlpha = halo.baseAlpha * (0.62 + energy * 0.88);
        ctx.drawImage(sprite, cx - radius, cy - radius, radius * 2, radius * 2);
      }

      // 2. Stage-only rhythmic pulse rings when no lyrics are present
      if (variant === 'stage') {
        const centerX = width * 0.5;
        const centerY = height * 0.46;
        const maxRing = minDim * 0.44;
        for (let rIdx = 0; rIdx < 2; rIdx += 1) {
          const ringPhase = ((musicTime * (beatOmega / (Math.PI * 2)) * 0.5 + rIdx * 0.5) % 1 + 1) % 1;
          const ringRadius = minDim * 0.09 + ringPhase * maxRing * (0.74 + energy * 0.28);
          const ringAlpha = (1 - ringPhase) * (playing ? 0.17 * (0.45 + energy) : 0.04);
          if (ringAlpha > 0.006) {
            ctx.beginPath();
            ctx.arc(centerX, centerY, ringRadius, 0, Math.PI * 2);
            ctx.strokeStyle = rIdx === 0
              ? `rgba(16, 185, 129, ${ringAlpha.toFixed(3)})`
              : `rgba(99, 102, 241, ${(ringAlpha * 0.85).toFixed(3)})`;
            ctx.lineWidth = 1.25 + (playing ? rawBeat * 0.8 : 0);
            ctx.stroke();
          }
        }
      }

      // 3. Drifting / orbiting bokeh light particles
      const motionBoost = playing ? 0.55 + energy * 1.4 : 0.20;
      const centerX = width * 0.5;
      const centerY = height * 0.46;

      for (const p of particlesRef.current) {
        const sprite = sprites[p.colorIdx];
        let px = p.x;
        let py = p.y;

        if (p.orbitRadius > 0) {
          p.orbitAngle += p.orbitSpeed * dtSec * motionBoost;
          const radialPulse = 1 + (playing ? rawBeat * 0.16 - 0.04 : 0) + Math.sin(visualClockSec * 0.8 + p.phase) * 0.05;
          px = centerX + Math.cos(p.orbitAngle) * p.orbitRadius * radialPulse;
          py = centerY + Math.sin(p.orbitAngle) * p.orbitRadius * 0.82 * radialPulse;
        } else {
          p.x += (p.vx + Math.sin(visualClockSec * 0.7 + p.phase) * 8) * dtSec * motionBoost;
          p.y += p.vy * dtSec * motionBoost;

          const pad = p.baseRadius * 1.4;
          if (p.y < -pad) {
            p.y = height + pad;
            p.x = ((p.x + width * 0.37) % width + width) % width;
          }
          if (p.x < -pad) p.x = width + pad;
          if (p.x > width + pad) p.x = -pad;
          px = p.x;
          py = p.y;
        }

        const twinkle = 0.5 + 0.5 * Math.sin(visualClockSec * p.twinkleSpeed + p.phase);
        const radius = p.baseRadius * (0.82 + twinkle * 0.24 + (playing ? rawBeat * 0.32 + shimmerBoost * 0.12 : 0));
        const alpha = p.baseAlpha * (0.45 + twinkle * 0.45) * (0.45 + energy * 0.98);

        ctx.globalAlpha = Math.min(0.9, alpha);
        ctx.drawImage(sprite, px - radius, py - radius, radius * 2, radius * 2);
      }

      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    };

    resize();
    drawFrame(0.016, 0);

    let rafId = 0;
    let lastTickMs = 0;
    let visualClockSec = 0;

    const shouldAnimate = () =>
      activeRef.current &&
      !document.hidden &&
      !(motionQuery?.matches ?? false) &&
      (isPlayingRef.current || energyRef.current > 0.105);

    const tick = (nowMs: number) => {
      rafId = 0;
      if (!shouldAnimate()) {
        drawFrame(0.016, visualClockSec);
        return;
      }

      if (lastTickMs && nowMs - lastTickMs < FRAME_INTERVAL_MS) {
        rafId = requestAnimationFrame(tick);
        return;
      }

      const dtSec = lastTickMs ? Math.min(0.08, (nowMs - lastTickMs) / 1000) : 0.033;
      lastTickMs = nowMs;
      visualClockSec += dtSec;

      drawFrame(dtSec, visualClockSec);
      rafId = requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (rafId || !shouldAnimate()) return;
      lastTickMs = 0;
      rafId = requestAnimationFrame(tick);
    };
    startLoopRef.current = startLoop;

    const handleVisibilityOrMotion = () => {
      if (shouldAnimate()) {
        startLoop();
      } else if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          resize();
          drawFrame(0.016, visualClockSec);
        })
      : null;
    observer?.observe(container);

    document.addEventListener('visibilitychange', handleVisibilityOrMotion);
    motionQuery?.addEventListener?.('change', handleVisibilityOrMotion);

    if (shouldAnimate()) {
      startLoop();
    }

    return () => {
      startLoopRef.current = null;
      if (rafId) cancelAnimationFrame(rafId);
      observer?.disconnect();
      document.removeEventListener('visibilitychange', handleVisibilityOrMotion);
      motionQuery?.removeEventListener?.('change', handleVisibilityOrMotion);
    };
  }, [audioRef, variant, grooveSignature]);

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className={`pointer-events-none select-none overflow-hidden ${className}`}
    >
      <canvas ref={canvasRef} className="block w-full h-full" />
    </div>
  );
});

export default MusicLightParticles;

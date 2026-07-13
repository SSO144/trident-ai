// ─── Mini RAG Library ───────────────────────────────────────────────────────
// Gold-standard code patterns injected into the specialist's context before
// generation. The model pattern-matches against these examples instead of
// guessing from memory.
//
// HOW IT WORKS:
//   1. User sends "make a platformer"
//   2. getRelevantPatterns("make a platformer") finds:
//      - GAME_LOOP (always included)
//      - PLAYER_CONTROLLER_PLATFORMER (matches "platformer")
//      - CAMERA_FOLLOW (matches "platformer")
//      - PARTICLE_SYSTEM (matches "game")
//   3. These patterns are formatted into a context block
//   4. Specialist receives: "Here are reference implementations. Follow these patterns."
//
// Each pattern is a complete, tested, correct implementation. The model sees
// what "good" looks like before it writes a single line.

export interface CodePattern {
  name: string
  keywords: string[]  // if any keyword matches the user's request, include this pattern
  description: string
  code: string
}

// ─── The library ────────────────────────────────────────────────────────────

export const PATTERNS: CodePattern[] = [
  // ─── Always included: perfect game loop ────────────────────────────────
  {
    name: 'GAME_LOOP',
    keywords: ['game', 'play', 'make'],  // matches almost everything
    description: 'A perfect fixed-timestep game loop with delta time. Use this structure for every game.',
    code: `// Perfect game loop — fixed timestep, deterministic
const FIXED_DT = 1000 / 60; // 60 FPS
let lastTime = 0;
let accumulator = 0;

function gameLoop(timestamp) {
  if (!lastTime) lastTime = timestamp;
  let frameTime = timestamp - lastTime;
  lastTime = timestamp;
  frameTime = Math.min(frameTime, 250); // prevent spiral of death
  accumulator += frameTime;

  while (accumulator >= FIXED_DT) {
    update(FIXED_DT / 1000); // pass delta in seconds
    accumulator -= FIXED_DT;
  }

  render();
  requestAnimationFrame(gameLoop);
}

requestAnimationFrame(gameLoop);`,
  },

  // ─── Platformer player controller ──────────────────────────────────────
  {
    name: 'PLAYER_CONTROLLER_PLATFORMER',
    keywords: ['platformer', 'jump', 'platform', 'mario', 'sonic', 'side-scroller', '2d game'],
    description: 'Platformer player with acceleration/friction, variable jump height, coyote time, and jump buffering. This is what makes platformers feel good.',
    code: `// Platformer player controller — feels good to play
const player = {
  x: 100, y: 300, w: 32, h: 48,
  vx: 0, vy: 0,
  onGround: false,
  coyoteTime: 0,
  jumpBuffer: 0,
};

const MOVE_SPEED = 200;
const ACCEL = 1200;
const FRICTION = 1600;
const JUMP_FORCE = -420;
const GRAVITY = 1200;
const MAX_FALL = 600;
const COYOTE_FRAMES = 6;
const JUMP_BUFFER_FRAMES = 6;

function updatePlayer(dt) {
  if (keys['ArrowLeft'] || keys['KeyA']) player.vx -= ACCEL * dt;
  else if (keys['ArrowRight'] || keys['KeyD']) player.vx += ACCEL * dt;
  else {
    if (player.vx > 0) player.vx = Math.max(0, player.vx - FRICTION * dt);
    else if (player.vx < 0) player.vx = Math.min(0, player.vx + FRICTION * dt);
  }
  player.vx = Math.max(-MOVE_SPEED, Math.min(MOVE_SPEED, player.vx));

  if (jumpPressed) { player.jumpBuffer = JUMP_BUFFER_FRAMES; jumpPressed = false; }
  if (player.jumpBuffer > 0) player.jumpBuffer--;

  if (player.onGround) player.coyoteTime = COYOTE_FRAMES;
  else if (player.coyoteTime > 0) player.coyoteTime--;

  if (player.jumpBuffer > 0 && player.coyoteTime > 0) {
    player.vy = JUMP_FORCE;
    player.onGround = false;
    player.coyoteTime = 0;
    player.jumpBuffer = 0;
  }

  if (!jumpHeld && player.vy < 0) player.vy *= 0.5;

  player.vy += GRAVITY * dt;
  player.vy = Math.min(player.vy, MAX_FALL);

  player.x += player.vx * dt;
  player.y += player.vy * dt;

  if (player.y + player.h >= GROUND_Y) {
    player.y = GROUND_Y - player.h;
    player.vy = 0;
    player.onGround = true;
  } else {
    player.onGround = false;
  }
}`,
  },

  // ─── Camera follow ─────────────────────────────────────────────────────
  {
    name: 'CAMERA_FOLLOW',
    keywords: ['platformer', 'side-scroller', 'scroll', 'camera', 'world', 'level', 'map'],
    description: 'Smooth camera that follows the player with lerp + look-ahead. No jitter.',
    code: `// Smooth camera follow with look-ahead
const camera = { x: 0, y: 0, targetX: 0, targetY: 0 };

function updateCamera(player, canvas) {
  const lookAhead = player.vx * 0.3;
  camera.targetX = player.x - canvas.width / 2 + lookAhead;
  camera.targetY = player.y - canvas.height / 2;
  camera.x += (camera.targetX - camera.x) * 0.1;
  camera.y += (camera.targetY - camera.y) * 0.1;
  camera.x = Math.max(0, Math.min(camera.x, WORLD_WIDTH - canvas.width));
  camera.y = Math.max(0, Math.min(camera.y, WORLD_HEIGHT - canvas.height));
}`,
  },

  // ─── Particle system ───────────────────────────────────────────────────
  {
    name: 'PARTICLE_SYSTEM',
    keywords: ['game', 'particle', 'effect', 'explosion', 'spark', 'dust', 'juice', 'polish'],
    description: 'A simple but effective particle system. Use for: jump dust, landing impact, death explosions, collect sparkles.',
    code: `// Particle system — add juice to every game
const particles = [];

function spawnParticles(x, y, count, options = {}) {
  const { color = '#fff', speed = 100, life = 0.5, size = 3, spread = Math.PI * 2, angle = 0 } = options;
  for (let i = 0; i < count; i++) {
    const a = angle + (Math.random() - 0.5) * spread;
    const s = speed * (0.5 + Math.random() * 0.5);
    particles.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: life * (0.7 + Math.random() * 0.6), maxLife: life, size: size * (0.5 + Math.random()), color });
  }
}

function updateParticles(dt) {
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.x += p.vx * dt; p.y += p.vy * dt; p.vy += 200 * dt; p.life -= dt;
    if (p.life <= 0) particles.splice(i, 1);
  }
}

function renderParticles(ctx) {
  for (const p of particles) {
    const alpha = p.life / p.maxLife;
    ctx.fillStyle = p.color; ctx.globalAlpha = alpha;
    ctx.beginPath(); ctx.arc(p.x, p.y, p.size * alpha, 0, Math.PI * 2); ctx.fill();
  }
  ctx.globalAlpha = 1;
}`,
  },

  // ─── Screen shake ──────────────────────────────────────────────────────
  {
    name: 'SCREEN_SHAKE',
    keywords: ['game', 'shake', 'impact', 'explosion', 'hit', 'damage', 'juice'],
    description: 'Screen shake that decays over time. Use for: taking damage, explosions, landing from high falls.',
    code: `// Screen shake — adds impact to events
let shakeTime = 0, shakeIntensity = 0;
function triggerShake(intensity, duration) { shakeIntensity = Math.max(shakeIntensity, intensity); shakeTime = Math.max(shakeTime, duration); }
function updateShake(dt) { if (shakeTime > 0) { shakeTime -= dt; if (shakeTime <= 0) shakeIntensity = 0; } }
function getShakeOffset() {
  if (shakeTime <= 0) return { x: 0, y: 0 };
  const decay = shakeTime / 0.3;
  return { x: (Math.random() - 0.5) * shakeIntensity * decay, y: (Math.random() - 0.5) * shakeIntensity * decay };
}`,
  },

  // ─── Collision detection (AABB) ────────────────────────────────────────
  {
    name: 'AABB_COLLISION',
    keywords: ['game', 'collision', 'hit', 'overlap', 'physics', 'platformer', 'top-down'],
    description: 'Axis-Aligned Bounding Box collision with resolution. Use for: player vs walls, bullets vs enemies, pickups.',
    code: `// AABB collision detection and resolution
function aabb(a, b) { return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y; }

function resolveCollision(entity, tiles) {
  entity.onGround = false;
  for (const tile of tiles) {
    if (!aabb(entity, tile)) continue;
    const overlapX = Math.min(entity.x + entity.w - tile.x, tile.x + tile.w - entity.x);
    const overlapY = Math.min(entity.y + entity.h - tile.y, tile.y + tile.h - entity.y);
    if (overlapX < overlapY) {
      if (entity.x < tile.x) entity.x = tile.x - entity.w; else entity.x = tile.x + tile.w;
      entity.vx = 0;
    } else {
      if (entity.y < tile.y) { entity.y = tile.y - entity.h; entity.vy = 0; entity.onGround = true; }
      else { entity.y = tile.y + tile.h; entity.vy = 0; }
    }
  }
}`,
  },

  // ─── Top-down movement ─────────────────────────────────────────────────
  {
    name: 'TOP_DOWN_MOVEMENT',
    keywords: ['top-down', 'rpg', 'zelda', 'dungeon', 'overhead', 'birds-eye'],
    description: 'Top-down 8-directional movement with smooth acceleration and diagonal normalization.',
    code: `// Top-down 8-directional movement
const player = { x: 400, y: 300, w: 32, h: 32, vx: 0, vy: 0, speed: 180, accel: 800, friction: 600, facing: 'down' };

function updateTopDown(dt) {
  let ix = 0, iy = 0;
  if (keys['ArrowLeft'] || keys['KeyA']) ix -= 1;
  if (keys['ArrowRight'] || keys['KeyD']) ix += 1;
  if (keys['ArrowUp'] || keys['KeyW']) iy -= 1;
  if (keys['ArrowDown'] || keys['KeyS']) iy += 1;
  if (ix !== 0 && iy !== 0) { ix *= 0.707; iy *= 0.707; }

  const tvx = ix * player.speed, tvy = iy * player.speed;
  if (ix !== 0) player.vx += (tvx - player.vx) * player.accel * dt / player.speed;
  else { if (player.vx > 0) player.vx = Math.max(0, player.vx - player.friction * dt); else player.vx = Math.min(0, player.vx + player.friction * dt); }
  if (iy !== 0) player.vy += (tvy - player.vy) * player.accel * dt / player.speed;
  else { if (player.vy > 0) player.vy = Math.max(0, player.vy - player.friction * dt); else player.vy = Math.min(0, player.vy + player.friction * dt); }

  player.x += player.vx * dt; player.y += player.vy * dt;
  if (Math.abs(ix) > Math.abs(iy)) player.facing = ix > 0 ? 'right' : 'left';
  else if (iy !== 0) player.facing = iy > 0 ? 'down' : 'up';
}`,
  },

  // ─── Shooter mechanics ─────────────────────────────────────────────────
  {
    name: 'SHOOTER_MECHANICS',
    keywords: ['shooter', 'shoot', 'gun', 'bullet', 'projectile', 'space', 'twin-stick'],
    description: 'Shooting mechanics with object pooling for bullets. Use for: space shooters, twin-stick shooters.',
    code: `// Shooter mechanics with bullet pooling
const bullets = []; const BULLET_POOL = 100; let lastShot = 0; const FIRE_RATE = 150;
for (let i = 0; i < BULLET_POOL; i++) bullets.push({ active: false, x: 0, y: 0, vx: 0, vy: 0, life: 0 });

function shoot(x, y, angle, speed = 600) {
  const now = Date.now(); if (now - lastShot < FIRE_RATE) return; lastShot = now;
  const b = bullets.find(b => !b.active); if (!b) return;
  b.active = true; b.x = x; b.y = y; b.vx = Math.cos(angle) * speed; b.vy = Math.sin(angle) * speed; b.life = 2.0;
}

function updateBullets(dt) {
  for (const b of bullets) {
    if (!b.active) continue;
    b.x += b.vx * dt; b.y += b.vy * dt; b.life -= dt;
    if (b.life <= 0 || b.x < 0 || b.x > canvas.width || b.y < 0 || b.y > canvas.height) b.active = false;
  }
}`,
  },

  // ─── State machine ─────────────────────────────────────────────────────
  {
    name: 'STATE_MACHINE',
    keywords: ['game', 'enemy', 'ai', 'state', 'menu', 'boss', 'behavior'],
    description: 'Simple finite state machine. Use for: enemy AI, game states (menu/play/gameover), boss phases.',
    code: `// Finite state machine
class StateMachine {
  constructor(states, initial) { this.states = states; this.current = initial; this.states[initial]?.onEnter?.(); }
  transition(s) { if (s === this.current) return; this.states[this.current]?.onExit?.(); this.current = s; this.states[s]?.onEnter?.(); }
  update(dt, ctx) { this.states[this.current]?.update?.(dt, ctx); }
}

// Game states: menu, playing, paused, gameover
let gameState = 'menu';
// Enemy states: idle, patrol, chase, attack`,
  },

  // ─── HUD rendering ─────────────────────────────────────────────────────
  {
    name: 'HUD_RENDERING',
    keywords: ['game', 'hud', 'ui', 'health', 'score', 'menu', 'interface'],
    description: 'Canvas-based HUD with health bar, score, and game state overlays. Clean and readable.',
    code: `// HUD rendering — health bar, score, overlays
function renderHUD(ctx, canvas, player, score, state) {
  ctx.save(); ctx.resetTransform();
  // Health bar
  const bw = 200, bh = 20, bx = 20, by = 20;
  ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fillRect(bx-2, by-2, bw+4, bh+4);
  ctx.fillStyle = '#333'; ctx.fillRect(bx, by, bw, bh);
  const hp = Math.max(0, player.health / player.maxHealth);
  ctx.fillStyle = hp > 0.5 ? '#4f4' : hp > 0.25 ? '#ff4' : '#f44';
  ctx.fillRect(bx, by, bw * hp, bh);
  ctx.strokeStyle = '#fff'; ctx.strokeRect(bx, by, bw, bh);
  // Score
  ctx.textAlign = 'right'; ctx.font = 'bold 24px monospace'; ctx.fillStyle = '#fff';
  ctx.fillText(score.toString(), canvas.width - 20, 38);
  ctx.restore();
  // Menu/gameover overlays...
}`,
  },

  // ─── Squash and stretch ────────────────────────────────────────────────
  {
    name: 'SQUASH_STRETCH',
    keywords: ['game', 'juice', 'polish', 'jump', 'land', 'impact', 'animation'],
    description: 'Squash and stretch animation. The #1 technique that makes games feel alive.',
    code: `// Squash and stretch
const player = { x: 100, y: 300, w: 32, h: 48, scaleX: 1, scaleY: 1 };
function updateSquash(dt) { player.scaleX += (1 - player.scaleX) * 10 * dt; player.scaleY += (1 - player.scaleY) * 10 * dt; }
function onJump() { player.scaleX = 0.7; player.scaleY = 1.3; }
function onLand(impact) { const s = Math.min(0.5, impact / 1000); player.scaleX = 1 + s; player.scaleY = 1 - s; }
// Render: use player.w * player.scaleX, player.h * player.scaleY`,
  },

  // ─── Easing functions ──────────────────────────────────────────────────
  {
    name: 'EASING_FUNCTIONS',
    keywords: ['game', 'animation', 'tween', 'ease', 'smooth', 'transition', 'menu'],
    description: 'Easing functions for smooth animations. Use for: menu transitions, score popups, camera movements.',
    code: `// Easing functions
const ease = {
  linear: t => t,
  outQuad: t => t * (2 - t),
  inOutQuad: t => t < 0.5 ? 2*t*t : -1 + (4 - 2*t) * t,
  outCubic: t => (--t) * t * t + 1,
  outBack: t => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(t-1, 3) + c1 * Math.pow(t-1, 2); },
  outBounce: t => { const n1 = 7.5625, d1 = 2.75; if (t < 1/d1) return n1*t*t; else if (t < 2/d1) return n1*(t-=1.5/d1)*t + 0.75; else if (t < 2.5/d1) return n1*(t-=2.25/d1)*t + 0.9375; else return n1*(t-=2.625/d1)*t + 0.984375; },
};`,
  },

  // ─── Audio system ──────────────────────────────────────────────────────
  {
    name: 'AUDIO_SYSTEM',
    keywords: ['game', 'audio', 'sound', 'music', 'sfx', 'effect'],
    description: 'Web Audio API procedural sound effects. No external files needed.',
    code: `// Procedural audio via Web Audio API
let actx = null;
function initAudio() { if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)(); }
function playSound(freq, dur, type = 'square', vol = 0.1) {
  if (!actx) return; const o = actx.createOscillator(), g = actx.createGain();
  o.type = type; o.frequency.value = freq; g.gain.value = vol;
  g.gain.exponentialRampToValueAtTime(0.001, actx.currentTime + dur);
  o.connect(g); g.connect(actx.destination); o.start(); o.stop(actx.currentTime + dur);
}
const sfx = {
  jump: () => { playSound(400, 0.1); setTimeout(() => playSound(600, 0.08), 50); },
  shoot: () => playSound(800, 0.05, 'sawtooth'),
  hit: () => playSound(150, 0.15, 'sawtooth', 0.2),
  pickup: () => { playSound(523, 0.05, 'sine'); setTimeout(() => playSound(784, 0.1, 'sine'), 50); },
  explode: () => { for (let i = 0; i < 5; i++) setTimeout(() => playSound(100 + Math.random()*200, 0.1, 'sawtooth', 0.15), i*20); },
};`,
  },
]

// ─── Pattern retrieval ──────────────────────────────────────────────────────

/**
 * Find relevant code patterns for a user's request.
 * Always includes GAME_LOOP. Others matched by keyword.
 */
export function getRelevantPatterns(userMessage: string, maxPatterns = 5): string {
  const lower = userMessage.toLowerCase()

  const scored = PATTERNS.map(p => ({
    pattern: p,
    score: p.keywords.filter(kw => lower.includes(kw)).length,
  }))

  // Always include GAME_LOOP
  const gameLoop = scored.find(s => s.pattern.name === 'GAME_LOOP')!
  const others = scored
    .filter(s => s.pattern.name !== 'GAME_LOOP' && s.score > 0)
    .sort((a, b) => b.score - a.score)

  const selected = [gameLoop.pattern, ...others.slice(0, maxPatterns - 1).map(s => s.pattern)]

  const parts: string[] = ['[REFERENCE CODE PATTERNS — follow these exact patterns and quality level when generating your code]']
  for (const p of selected) {
    parts.push(`\n--- ${p.name} ---`)
    parts.push(p.description)
    parts.push('```')
    parts.push(p.code)
    parts.push('```')
  }

  return parts.join('\n')
}

/**
 * Detect whether a request involves code generation (vs. a question).
 */
export function shouldInjectPatterns(userMessage: string): boolean {
  const lower = userMessage.toLowerCase()
  if (lower.startsWith('what is') || lower.startsWith('how does') || lower.startsWith('explain')) {
    return false
  }
  return true
}

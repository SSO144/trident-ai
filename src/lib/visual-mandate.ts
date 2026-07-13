// ─── Visual Quality Mandate ─────────────────────────────────────────────────
// A short, punchy visual quality block injected at the TOP of the user message.
// Models pay more attention to the user message than the system prompt, so
// putting visual quality rules here ensures they're not ignored.
//
// This is the difference between "flat rectangles on solid blue" and
// "polished game with gradients, glow, particles, and multiple shapes."

/**
 * Returns the visual quality mandate block.
 * Placed at the very top of the enhanced user message — before RAG, plan, etc.
 */
export function getVisualQualityMandate(): string {
  return `VISUAL QUALITY MANDATE — READ THIS BEFORE WRITING ANY CODE:

❌ BAD (will be rejected): flat fillRect squares on a solid color background. No gradients. No glow. Single-shape characters. Static background.
✅ GOOD (what you must produce): See specific rules below.

ABSOLUTE REQUIREMENTS (all of these, no exceptions):
1. EVERY entity (player, enemy, item) must be drawn with AT LEAST 2-3 shapes combined. Example: player = rounded rect body + circle head + small rect eyes. NOT a single fillRect.
2. EVERY shape must use ctx.createLinearGradient or ctx.createRadialGradient — NEVER flat fillStyle with a solid color. Even the background must be a gradient.
3. ADD GLOW: use ctx.shadowBlur = 10-20 + ctx.shadowColor on important entities (player, enemies, projectiles, pickups).
4. BACKGROUND: must have at least 2 layers — a gradient sky + moving particles/stars/parallax. NEVER a flat solid color.
5. PARTICLES on EVERY action: jump → dust particles, land → impact particles, collect → sparkle particles, die → explosion particles. Use the particle system pattern provided.
6. SCREEN SHAKE on impacts: landing hard, getting hit, explosions.
7. SQUASH & STRETCH on the player: stretch when jumping, squash when landing.
8. ANIMATED title screen with pulsing/floating text and animated background.
9. COLOR PALETTE: use a cohesive palette — NOT random colors. Pick 3-4 colors that work together (e.g., neon purple/cyan/pink on dark, or warm orange/red/gold on dark).
10. ROUNDED CORNERS: use ctx.roundRect() or manual arc-based rounding — NEVER sharp-cornered fillRect for characters/UI.

Here is an example of GOOD player rendering code:
\`\`\`
// GOOD — layered shapes with gradient + glow
function drawPlayer(ctx, p) {
  ctx.save();
  ctx.shadowBlur = 15;
  ctx.shadowColor = '#4af';

  // Body — rounded rect with gradient
  const grad = ctx.createLinearGradient(p.x, p.y, p.x, p.y + p.h);
  grad.addColorStop(0, '#5cf');
  grad.addColorStop(1, '#28a');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.roundRect(p.x, p.y, p.w, p.h, 8);
  ctx.fill();

  // Head — circle with gradient
  const headGrad = ctx.createRadialGradient(p.x + p.w/2, p.y - 5, 2, p.x + p.w/2, p.y - 5, 12);
  headGrad.addColorStop(0, '#fff');
  headGrad.addColorStop(1, '#5cf');
  ctx.fillStyle = headGrad;
  ctx.beginPath();
  ctx.arc(p.x + p.w/2, p.y - 5, 10, 0, Math.PI * 2);
  ctx.fill();

  // Eyes — two small dark circles
  ctx.shadowBlur = 0;
  ctx.fillStyle = '#114';
  ctx.beginPath();
  ctx.arc(p.x + p.w/2 - 3, p.y - 6, 2, 0, Math.PI * 2);
  ctx.arc(p.x + p.w/2 + 3, p.y - 6, 2, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}
\`\`\`

Here is an example of GOOD background rendering:
\`\`\`
// GOOD — gradient sky + animated stars + parallax hills
function drawBackground(ctx, w, h, time) {
  // Gradient sky
  const sky = ctx.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, '#0a0a2a');
  sky.addColorStop(0.5, '#1a1a4a');
  sky.addColorStop(1, '#2a1a3a');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);

  // Animated stars (twinkling)
  for (const s of stars) {
    const twinkle = 0.5 + 0.5 * Math.sin(time * s.speed + s.phase);
    ctx.fillStyle = 'rgba(255,255,255,' + twinkle + ')';
    ctx.beginPath();
    ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
    ctx.fill();
  }
}
\`\`\`

DO NOT produce flat rectangles. DO NOT use solid colors. DO NOT skip particles. If your output looks like it could have been made in 5 minutes with fillRect, it will be REJECTED and you will be asked to redo it.

Now implement the user's request following these visual standards.`;
}

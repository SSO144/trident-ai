// ─── Specialized Game-Type Prompts ─────────────────────────────────────────
// Instead of one generic "game_coder" prompt, we detect the game type and
// inject domain-specific best practices. This is the difference between a
// generic platformer and one that feels good to play.
//
// Each prompt encodes knowledge that experienced game devs know but models
// often forget: coyote time for platformers, object pooling for shooters,
// match-3 detection for puzzle games, etc.

export type GameType =
  | 'platformer'
  | 'shooter'
  | 'puzzle'
  | 'rpg'
  | 'racing'
  | 'tower-defense'
  | 'rhythm'
  | 'fighting'
  | 'arcade'
  | 'sandbox'
  | 'generic'

interface GameTypeInfo {
  type: GameType
  displayName: string
  keywords: string[]
  /** Domain-specific requirements appended to the system prompt */
  requirements: string
}

const GAME_TYPES: GameTypeInfo[] = [
  {
    type: 'platformer',
    displayName: 'Platformer',
    keywords: ['platformer', 'jump', 'platform', 'mario', 'sonic', 'side-scroller', '2d platformer'],
    requirements: `PLATFORMER-SPECIFIC REQUIREMENTS:
- Implement COYOTE TIME (6 frames after leaving ground, player can still jump)
- Implement JUMP BUFFERING (6 frames before landing, jump press is remembered)
- Implement VARIABLE JUMP HEIGHT (release jump early = shorter jump, cut vy by 50%)
- Player movement MUST use acceleration/friction, NOT instant velocity changes
- Player must have squash-and-stretch on jump (stretch vertical) and land (squash horizontal)
- Spawn dust particles when landing from a fall
- Camera must follow player with smooth lerp (0.1 factor) + look-ahead in movement direction
- Include at least 3 platform heights and 1 moving platform
- Death pit at the bottom of the screen (falling = respawn)
- Collectibles that give score + spawn sparkle particles`,
  },
  {
    type: 'shooter',
    displayName: 'Shooter',
    keywords: ['shooter', 'shoot', 'gun', 'bullet', 'projectile', 'space shooter', 'twin-stick', 'arena'],
    requirements: `SHOOTER-SPECIFIC REQUIREMENTS:
- Use OBJECT POOLING for bullets (pre-allocate 100, reuse inactive ones — never create new objects in the game loop)
- Implement FIRE RATE limiting (minimum ms between shots)
- Bullets must have a lifetime/distance limit and be deactivated (not destroyed) when expired
- Enemy spawning with increasing difficulty over time
- Screen shake on player hit and explosions
- Particle burst on enemy death (8-15 particles, colored to match enemy)
- Player health bar at top-left, score at top-right
- WASD for movement, mouse OR arrow keys for aiming, Space/Click to shoot
- At least 2 enemy types with different behaviors (chaser + shooter)`,
  },
  {
    type: 'puzzle',
    displayName: 'Puzzle',
    keywords: ['puzzle', 'match', 'match-3', 'tetris', 'slide', 'connect', 'grid', 'tile', 'swap'],
    requirements: `PUZZLE-SPECIFIC REQUIREMENTS:
- Grid-based gameplay with clear visual tiles
- Each tile/cell must be clearly bordered and distinguishable
- Smooth animation when tiles move (tween/lerp, never instant teleport)
- Visual feedback on valid moves (highlight valid targets)
- Score counter with combo/multiplier system for chained matches
- Win condition must be clearly communicated (overlay with "You Win!")
- Timer or move counter to add tension
- Particle burst on successful match/clear
- Sound effect on match (use Web Audio API)
- At least one special tile type (bomb, rainbow, wildcard)`,
  },
  {
    type: 'rpg',
    displayName: 'RPG',
    keywords: ['rpg', 'dungeon', 'zelda', 'adventure', 'quest', 'character', 'level up', 'stats', 'inventory'],
    requirements: `RPG-SPECIFIC REQUIREMENTS:
- Top-down movement (8-directional with diagonal normalization)
- Player stats: health, max health, level, XP, attack power
- At least 1 enemy type with simple AI (detect player within range → chase → attack)
- Health bar above player and enemies
- XP bar at bottom of screen
- Level up when XP reaches threshold (increase max health, show "Level Up!" text)
- At least 1 collectible item (potion/coin/chest)
- Dialogue system: NPC with text box at bottom of screen, press Space to advance
- Inventory display (simple grid showing collected items)
- Save/load state to localStorage (player position, health, level, inventory)`,
  },
  {
    type: 'racing',
    displayName: 'Racing',
    keywords: ['racing', 'race', 'car', 'drive', 'track', 'lap', 'speed', 'vehicle'],
    requirements: `RACING-SPECIFIC REQUIREMENTS:
- Vehicle physics with acceleration, braking, and DRIFTING (lateral friction < forward friction)
- Steering must be speed-dependent (can't turn sharply at low speed)
- Track must have boundaries (going off-track slows the vehicle)
- Lap counter and lap timer displayed on HUD
- Checkpoints that must be passed in order (can't skip)
- Speedometer showing current speed
- At least 1 AI opponent that follows a waypoint path
- Minimap in corner showing track + player + opponents
- Boost mechanic (hold Shift for speed boost with cooldown)
- Screen shake at high speeds (subtle) and on collisions`,
  },
  {
    type: 'tower-defense',
    displayName: 'Tower Defense',
    keywords: ['tower defense', 'tower', 'defense', 'wave', 'enemy path', 'place tower', 'strategy'],
    requirements: `TOWER DEFENSE-SPECIFIC REQUIREMENTS:
- Fixed path that enemies follow (waypoint-based, not free movement)
- Tower placement system (click empty tile to place, cost shown)
- At least 3 tower types: basic (cheap, low damage), cannon (splash damage), sniper (long range, high damage)
- Currency system (earn gold from killing enemies, spend on towers)
- Wave system with increasing difficulty (more enemies + stronger types per wave)
- Wave counter and "Next Wave" button
- Enemy health bars
- Tower range visualization (circle when hovering a placed tower)
- Sell tower for partial refund
- Game over if enemies reach the end of the path`,
  },
  {
    type: 'rhythm',
    displayName: 'Rhythm',
    keywords: ['rhythm', 'music', 'beat', 'dance', 'tap', 'timing', 'notes'],
    requirements: `RHYTHM-SPECIFIC REQUIREMENTS:
- Notes/arrows that scroll toward a hit zone
- Hit detection with timing windows: Perfect, Good, Miss
- Score with combo counter (consecutive hits multiply score)
- Visual feedback on hit: text popup ("Perfect!", "Good", "Miss") with fade animation
- Health bar that decreases on miss, increases on hit
- Song progress bar at top
- At least 4 lanes (left, down, up, right — DDR style)
- Notes must be synced to a beat pattern (use setInterval or timestamped events)
- Hit zone visual indicator (stationary arrows at the bottom)
- Particle burst on Perfect hit`,
  },
  {
    type: 'fighting',
    displayName: 'Fighting',
    keywords: ['fighting', 'fighter', 'street fighter', 'mortal kombat', 'combo', 'punch', 'kick', 'health bar'],
    requirements: `FIGHTING-SPECIFIC REQUIREMENTS:
- Two characters facing each other (Player 1 left, Player 2/AI right)
- Health bars at top (P1 left, P2 right, depleting toward center)
- Attack moves: light attack (fast, low damage), heavy attack (slow, high damage), special (projectile or area)
- Block mechanic (hold back to reduce damage by 80%)
- Combo system: chaining attacks within a window increases damage
- Hit stun (character flashes and can't act for 0.3s after being hit)
- Knockback on hit (character slides back)
- Screen shake on heavy hits
- Round system: best of 3, "Round 1 — Fight!" intro text
- Character must always face the opponent (auto-flip)`,
  },
  {
    type: 'arcade',
    displayName: 'Arcade',
    keywords: ['arcade', 'pong', 'breakout', 'snake', 'flappy', 'dodge', 'collect', 'avoid'],
    requirements: `ARCADE-SPECIFIC REQUIREMENTS:
- Simple one-button or arrow-key-only controls
- Score that increases over time or with actions
- Increasing difficulty (speed up, more obstacles, faster spawns)
- Lives system (3 lives, lose one on hit, game over at 0)
- High score saved to localStorage and displayed on game over
- Instant respawn (minimal downtime after death)
- "Press Space to Start" → Playing → Game Over → "Press Space to Restart" flow
- Particle effects on scoring and death
- Clean, readable visuals (high contrast, clear shapes)`,
  },
  {
    type: 'sandbox',
    displayName: 'Sandbox',
    keywords: ['sandbox', 'sandbox game', 'build', 'create', 'place', 'mine', 'craft', 'terrain'],
    requirements: `SANDBOX-SPECIFIC REQUIREMENTS:
- Grid-based world that can be modified by the player
- At least 3 placeable/removable block types with different colors
- Player can move freely (top-down or side view) and interact with blocks
- Simple inventory (selected block type shown in HUD)
- Block placement: click to place, right-click to remove
- Camera follows player
- Day/night cycle (background color changes over time)
- At least 1 entity (animal/enemy) that wanders the world
- World generation: procedural terrain with at least 2 biomes (colors)`,
  },
]

/**
 * Detect the game type from the user's message.
 * Returns 'generic' if no specific type is detected.
 */
export function detectGameType(userMessage: string): GameType {
  const lower = userMessage.toLowerCase()

  // Score each game type by keyword matches
  const scored = GAME_TYPES.map(gt => ({
    type: gt.type,
    score: gt.keywords.filter(kw => lower.includes(kw)).length,
  }))

  // Pick the highest-scoring type
  scored.sort((a, b) => b.score - a.score)

  if (scored[0].score > 0) {
    return scored[0].type
  }

  return 'generic'
}

/**
 * Get the specialized requirements for a game type.
 * Returns empty string for 'generic' (uses the default system prompt).
 */
export function getGameTypeRequirements(gameType: GameType): string {
  if (gameType === 'generic') return ''
  const info = GAME_TYPES.find(gt => gt.type === gameType)
  return info?.requirements || ''
}

/**
 * Get the display name for a game type (for logging).
 */
export function getGameTypeDisplayName(gameType: GameType): string {
  const info = GAME_TYPES.find(gt => gt.type === gameType)
  return info?.displayName || 'Generic'
}

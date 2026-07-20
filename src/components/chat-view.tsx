'use client'

import { useRef, useEffect, useState, FormEvent, KeyboardEvent, useMemo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import Image from 'next/image'
import { useAppStore, AGENTS, GROQ_AGENTS, Message, Conversation, formatTokens, NormalScale, TritosScale, getNormalScaleLabel, getTritosScaleLabel } from '@/lib/store'
import { sendChatGroq, sendChatOllama, getGroqKey, setGroqKey, getOllamaUrl, setOllamaUrl, GROQ_SERVERS, getActiveServer, setActiveServer, type GroqServer, type QueueUpdate, leaveQueue } from '@/lib/ollama'
import { UserMenu } from '@/components/user-menu'
import {
  Send,
  Menu,
  Plus,
  MessageSquare,
  ChevronLeft,
  Code, Layers, Cpu, Shield, Search,
  Settings,
  Download,
  Copy,
  Check,
  Eye,
  EyeOff,
  FileCode,
  Sparkles,
  Play,
  CreditCard,
  Pencil,
  Trash2,
  X as XIcon,
  RotateCcw,
  ChevronDown,
  Globe,
} from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import JSZip from 'jszip'

// ─── Thinking block extraction ────────────────────────────────────────────
// Captures <think>...</think> blocks emitted by reasoning models and shows
// them as a collapsible "Thinking" section, like Claude's extended thinking UI.
function parseThinking(raw: string): { thinking: string; content: string } {
  const thinkParts: string[] = []
  const cleaned = raw.replace(/<think>([\s\S]*?)<\/think>/gi, (_: string, block: string) => {
    thinkParts.push(block.trim())
    return ''
  })
  return {
    thinking: thinkParts.join('\n\n').trim(),
    content: cleaned
      .replace(/<\|channel\|>[\s\S]*?<\|message\|>/g, '')
      .replace(/<\|start\|>|<\|end\|>/g, '')
      .trim(),
  }
}

function ThinkingBlock({ thinking }: { thinking: string }) {
  const [open, setOpen] = useState(false)
  if (!thinking) return null
  return (
    <div className="mb-2 rounded-lg border border-border/60 bg-muted/30 overflow-hidden">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors text-left"
      >
        <span className="w-1.5 h-1.5 rounded-full bg-primary/60 shrink-0 animate-pulse" />
        <span className="font-medium">Thinking</span>
        <ChevronDown className={`w-3 h-3 ml-auto transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="px-3 pb-3 pt-1 text-[11px] text-muted-foreground/80 whitespace-pre-wrap font-mono leading-relaxed max-h-64 overflow-y-auto border-t border-border/40">
          {thinking}
        </div>
      )}
    </div>
  )
}


// ─── File extraction from markdown ───────────────────────────────────────────

interface ExtractedFile {
  name: string
  code: string
  lang: string
  // True when the response was cut off (e.g. hit the token limit) before the
  // closing ``` fence arrived, so this file's code may be incomplete.
  truncated?: boolean
}

function extractFiles(markdown: string): ExtractedFile[] {
  // Defensive cleanup: some models occasionally leak raw reasoning/channel
  // markup into the visible content (e.g. Harmony-format tokens or <think>
  // blocks). Strip anything like that before parsing for code blocks.
  const cleaned = markdown
    .replace(/<\|channel\|>[\s\S]*?<\|message\|>/g, '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\|start\|>|<\|end\|>/g, '')

  const files: ExtractedFile[] = []
  const lines = cleaned.split('\n')
  let currentFile: ExtractedFile | null = null
  let inCodeBlock = false
  let codeLines: string[] = []
  const usedNames = new Set<string>()

  const extForLang: Record<string, string> = {
    html: 'index.html', htm: 'index.html',
    css: 'style.css',
    javascript: 'script.js', js: 'script.js',
    typescript: 'script.ts', ts: 'script.ts',
    jsx: 'component.jsx', tsx: 'component.tsx',
    python: 'main.py', py: 'main.py',
    csharp: 'Script.cs', cs: 'Script.cs',
    cpp: 'main.cpp', 'c++': 'main.cpp', c: 'main.c',
    glsl: 'shader.glsl', frag: 'shader.frag', vert: 'shader.vert', hlsl: 'shader.hlsl',
    json: 'data.json',
  }

  function uniqueName(base: string): string {
    if (!usedNames.has(base)) { usedNames.add(base); return base }
    const dot = base.lastIndexOf('.')
    const stem = dot > -1 ? base.slice(0, dot) : base
    const ext = dot > -1 ? base.slice(dot) : ''
    let n = 2
    while (usedNames.has(`${stem}${n}${ext}`)) n++
    const name = `${stem}${n}${ext}`
    usedNames.add(name)
    return name
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    // Accept "**Name.ext**", "**Name.ext**:", "File: **Name.ext**", etc.
    // Require no whitespace in the name so bolded prose like "**version 1.0**"
    // doesn't get mistaken for a filename.
    const fileMatch = line.match(/\*\*([^\s*]+\.\w+)\*\*/)
    if (fileMatch && !inCodeBlock) {
      currentFile = { name: fileMatch[1].trim(), code: '', lang: '' }
      continue
    }

    if (line.startsWith('```')) {
      if (inCodeBlock) {
        const lang = currentFile?.lang || ''
        const name = currentFile?.name || uniqueName(extForLang[lang.toLowerCase()] || 'file.txt')
        usedNames.add(name)
        files.push({ name, code: codeLines.join('\n'), lang })
        currentFile = null
        codeLines = []
        inCodeBlock = false
      } else {
        inCodeBlock = true
        const langMatch = line.match(/^```(\w+)/)
        if (langMatch) {
          if (currentFile) currentFile.lang = langMatch[1]
          else currentFile = { name: '', code: '', lang: langMatch[1] }
        }
      }
      continue
    }

    if (inCodeBlock) {
      codeLines.push(line)
    }
  }

  // The response may have been cut off (e.g. hit the token limit) before the
  // closing ``` fence arrived. Previously this meant the file was silently
  // dropped — no Preview, no Download, no Preview All — even though most of
  // the code was actually generated. Instead, surface it as a file marked
  // "truncated" so the user can still see/use/download what was produced.
  if (inCodeBlock && codeLines.some(l => l.trim().length > 0)) {
    const lang = currentFile?.lang || ''
    const name = currentFile?.name || uniqueName(extForLang[lang.toLowerCase()] || 'file.txt')
    usedNames.add(name)
    files.push({ name, code: codeLines.join('\n'), lang, truncated: true })
  }

  return files
}

async function downloadFilesAsZip(files: ExtractedFile[]) {
  const zip = new JSZip()
  for (const file of files) {
    zip.file(file.name, file.code)
  }
  const blob = await zip.generateAsync({ type: 'blob' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = 'trident-files.zip'
  a.click()
  URL.revokeObjectURL(url)
}

// ─── Agent avatar ──────────────────────────────────────────────────────────

function AgentAvatar({ size = 'sm', useTritos = false }: { size?: 'sm' | 'md', useTritos?: boolean }) {
  const dim = size === 'md' ? 'w-9 h-9' : 'w-8 h-8'
  return (
    <div className={`${dim} rounded-full flex items-center justify-center shrink-0 ${useTritos ? 'bg-purple-500/10 ring-1 ring-purple-500/20' : 'bg-accent ring-1 ring-border'}`}>
      <Image
        src={useTritos ? '/trident-logo-purple.png' : '/trident-logo.png'}
        alt={useTritos ? 'Tritos' : 'TridentAI'}
        width={20}
        height={20}
        quality={100}
        className="w-4 h-4 object-contain"
      />
    </div>
  )
}

// ─── Typing indicator ────────────────────────────────────────────────────────

function TypingIndicator({
  agent,
  useTritos = false,
  queueUpdate,
  onLeaveQueue,
  progressStage,
  progressPercent,
  isSearching,
  liveThinking,
}: {
  agent: string,
  useTritos?: boolean,
  queueUpdate?: QueueUpdate | null,
  onLeaveQueue?: () => void,
  progressStage?: string | null,
  progressPercent?: number,
  isSearching?: boolean,
  liveThinking?: string,
}) {
  // ─── Queue state: show position + estimated wait ──────────────────────
  if (queueUpdate && queueUpdate.state === 'queued') {
    const position = queueUpdate.position ?? 0
    const estWait = queueUpdate.estWaitSec ?? 0
    const estWaitText = estWait < 60 ? `~${estWait}s` : `~${Math.ceil(estWait / 60)} min`
    return (
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -8 }}
        className="flex items-center gap-3 px-4 py-3"
      >
        <div className="shrink-0">
          <AgentAvatar useTritos={useTritos} />
        </div>
        <div className="flex flex-col gap-1 px-3 py-2.5 rounded-lg bg-card border border-border">
          <div className="flex items-center gap-2 text-xs">
            <span className="text-foreground/80">
              {position === 0 ? 'Starting generation...' : `Queued — #${position + 1} in line`}
            </span>
            {position > 0 && (
              <span className="text-muted-foreground text-[10px]">est. {estWaitText}</span>
            )}
          </div>
          {position > 0 && (
            <div className="flex items-center gap-1.5">
              <div className="w-32 h-1 rounded-full bg-muted overflow-hidden">
                <div
                  className="h-full bg-primary rounded-full transition-all duration-500"
                  style={{ width: `${Math.max(5, 100 - (position * 15))}%` }}
                />
              </div>
              {onLeaveQueue && (
                <button
                  onClick={onLeaveQueue}
                  className="text-[10px] text-muted-foreground hover:text-foreground transition-colors ml-1"
                >
                  Leave
                </button>
              )}
            </div>
          )}
        </div>
      </motion.div>
    )
  }

  // ─── Processing state: show current pipeline stage ────────────────────
  if (queueUpdate && queueUpdate.state === 'processing') {
    const stageLabels: Record<string, string> = {
      promptforge: 'Understanding your request...',
      specialist: 'Generating code...',
      jsdom: 'Testing execution...',
      review: 'Reviewing for bugs...',
      fix: 'Fixing issues...',
      done: 'Finalizing...',
    }
    const stageLabel = stageLabels[queueUpdate.stage || ''] || 'Processing...'
    return (
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -8 }}
        className="flex items-center gap-3 px-4 py-3"
      >
        <div className="shrink-0">
          <AgentAvatar useTritos={useTritos} />
        </div>
        <div className="flex flex-col gap-1 px-3 py-2.5 rounded-lg bg-card border border-border">
          <div className="flex items-center gap-2">
            <div className="typing-dot w-1.5 h-1.5 rounded-full bg-primary" />
            <div className="typing-dot w-1.5 h-1.5 rounded-full bg-primary" />
            <div className="typing-dot w-1.5 h-1.5 rounded-full bg-primary" />
          </div>
          <span className="text-[10px] text-muted-foreground">{stageLabel}</span>
        </div>
      </motion.div>
    )
  }

  // ─── Default: typing dots with progress stage ────────────────────────
  // v1.1: Show live progress stage and percentage when available
  // v16.3: Also show the live reasoning stream in a collapsible Thinking panel
  const displayStage = progressStage || null
  const displayPercent = progressPercent || 0
  const hasThinking = !!(liveThinking && liveThinking.trim())

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -8 }}
      className="flex items-start gap-3 px-4 py-3"
    >
      <div className="shrink-0">
        <AgentAvatar useTritos={useTritos} />
      </div>
      <div className="flex flex-col gap-1.5 px-3 py-2.5 rounded-lg bg-card border border-border max-w-[min(640px,80vw)]">
        <div className="flex items-center gap-2">
          {isSearching ? (
            <Globe className="w-3.5 h-3.5 text-primary animate-pulse" />
          ) : (
            <>
              <div className="typing-dot w-1.5 h-1.5 rounded-full bg-primary" />
              <div className="typing-dot w-1.5 h-1.5 rounded-full bg-primary" />
              <div className="typing-dot w-1.5 h-1.5 rounded-full bg-primary" />
            </>
          )}
          {displayStage && (
            <span className="text-xs text-muted-foreground">{displayStage}</span>
          )}
        </div>
        {displayPercent > 0 && (
          <div className="w-32 h-1 rounded-full bg-muted overflow-hidden">
            <div
              className="h-full bg-primary rounded-full transition-all duration-500"
              style={{ width: `${displayPercent}%` }}
            />
          </div>
        )}
        {/* v16.3: Live reasoning stream */}
        {hasThinking && (
          <LiveThinkingPanel text={liveThinking!} />
        )}
      </div>
    </motion.div>
  )
}

// ─── v16.3: Live reasoning panel ─────────────────────────────────────────────
// Streams the model's reasoning text as it arrives. Auto-scrolls to the latest
// text. Mirrors the styling of the post-hoc ThinkingBlock for consistency.
function LiveThinkingPanel({ text }: { text: string }) {
  const [open, setOpen] = useState(true)
  const scrollRef = useRef<HTMLDivElement>(null)

  // Auto-scroll to the bottom as new text streams in.
  useEffect(() => {
    const el = scrollRef.current
    if (el && open) {
      el.scrollTop = el.scrollHeight
    }
  }, [text, open])

  return (
    <div className="mt-1 rounded-lg border border-border/60 bg-muted/30 overflow-hidden">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-muted/50 transition-colors text-left"
      >
        <span className="w-1.5 h-1.5 rounded-full bg-primary/60 shrink-0 animate-pulse" />
        <span className="font-medium text-[11px]">Thinking</span>
        <ChevronDown className={`w-3 h-3 ml-auto transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div
          ref={scrollRef}
          className="px-3 pb-3 pt-1 text-[11px] text-muted-foreground/80 whitespace-pre-wrap font-mono leading-relaxed max-h-56 overflow-y-auto border-t border-border/40"
        >
          {text}
          <span className="inline-block w-1.5 h-3 bg-primary/50 ml-0.5 animate-pulse align-middle" />
        </div>
      )}
    </div>
  )
}

// ─── File preview dialog ────────────────────────────────────────────────────

function buildPreviewHtml(file: ExtractedFile): string {
  const name = file.name.toLowerCase()
  // Already HTML — use as-is
  if (name.endsWith('.html') || name.endsWith('.htm') || file.lang === 'html') {
    return file.code
  }
  // JavaScript — wrap in an executable HTML page. Many AI-generated games
  // assume a <canvas id="gameCanvas"> already exists on the page (since
  // that's the convention this app's prompts encourage) — if we don't
  // provide one, getElementById returns null and the whole script throws
  // immediately, leaving a blank page with no visible clue why. We add a
  // default canvas AND surface any runtime error on-screen instead of
  // failing silently.
  if (name.endsWith('.js') || name.endsWith('.jsx') || name.endsWith('.ts') || name.endsWith('.tsx') || file.lang === 'javascript' || file.lang === 'typescript') {
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#111;color:#eee;font-family:system-ui,sans-serif;overflow:hidden;height:100vh}
canvas{display:block;margin:0 auto;background:#000;max-width:100%;max-height:100vh}
#trident-err{display:none;position:fixed;inset:0;padding:20px;background:#1a0000;color:#ff8a8a;font-family:ui-monospace,Consolas,monospace;font-size:12px;white-space:pre-wrap;overflow:auto;z-index:9999}
</style></head>
<body>
<canvas id="gameCanvas" width="960" height="540" tabindex="0"></canvas>
<div id="trident-err"></div>
<script>
window.onerror = function(msg, src, line, col) {
  var el = document.getElementById('trident-err');
  el.style.display = 'block';
  el.textContent = 'Preview error: ' + msg + '\\n(line ' + line + ', col ' + col + ')\\n\\nThis usually means the code expects something the standalone preview doesn\\'t provide (e.g. a specific element id, an asset file, or another script it depends on). Ask the AI to fix or explain this error.';
  return true;
};
// Keyboard controls need this document/window to actually have focus, which
// isn't automatic inside an iframe. Focus on load AND on first interaction.
window.addEventListener('load', function() { window.focus(); document.getElementById('gameCanvas').focus(); });
document.addEventListener('click', function() { window.focus(); document.getElementById('gameCanvas').focus(); });
<\/script>
<script>${file.code}<\/script>
</body></html>`
  }
  // CSS — wrap in a preview page
  if (name.endsWith('.css') || file.lang === 'css') {
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>${file.code}
body{margin:20px;font-family:system-ui,sans-serif;background:#111;color:#eee}
h1{font-size:1.5rem;margin-bottom:1rem}.box{width:200px;height:200px;background:#333;border-radius:8px;margin:1rem 0}
.btn{padding:10px 24px;border:none;border-radius:6px;background:#0070f3;color:#fff;cursor:pointer;font-size:14px;margin:8px 4px}
.card{padding:20px;background:#1a1a1a;border-radius:8px;border:1px solid #333;max-width:400px}
</style></head>
<body><h1>CSS Preview</h1><div class="box"></div><button class="btn">Button</button><div class="card"><h2>Card Title</h2><p>Sample card content</p></div></body></html>`
  }
  // GLSL/HLSL shaders — render with WebGL
  if (name.endsWith('.glsl') || name.endsWith('.hlsl') || name.endsWith('.vert') || name.endsWith('.frag') || name.endsWith('.shader') || file.lang?.includes('glsl') || file.lang?.includes('hlsl')) {
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>*{margin:0;padding:0}body{overflow:hidden}canvas{display:block;width:100vw;height:100vh}</style></head>
<body><canvas id="c"></canvas>
<script>
const gl=document.getElementById('c').getContext('webgl');
if(!gl){document.body.innerHTML='<p style="color:#fff;padding:20px">WebGL not supported</p>';throw''}
const vs=\`attribute vec2 p;void main(){gl_Position=vec4(p,0,1);}\`;
let fs=${JSON.stringify(file.code)};
// Strip #version if present for WebGL compatibility
fs=fs.replace(/#version\\s+\\d+\\s*\\n/g,'');
// If it looks like a fragment shader, use it directly
if(fs.includes('gl_FragColor')||fs.includes('out vec4')){
const vshader=gl.createShader(gl.VERTEX_SHADER);gl.shaderSource(vshader,vs);gl.compileShader(vshader);
const fshader=gl.createShader(gl.FRAGMENT_SHADER);gl.shaderSource(fshader,fs);gl.compileShader(fshader);
const prog=gl.createProgram();gl.attachShader(prog,vshader);gl.attachShader(prog,fshader);gl.linkProgram(prog);gl.useProgram(prog);
const buf=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,buf);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),gl.STATIC_DRAW);
const p=gl.getAttribLocation(prog,'p');gl.enableVertexAttribArray(p);gl.vertexAttribPointer(p,2,gl.FLOAT,false,0,0);
const uTime=gl.getUniformLocation(prog,'uTime');const uRes=gl.getUniformLocation(prog,'uResolution');
function loop(t){gl.viewport(0,0,innerWidth,innerHeight);if(uTime)gl.uniform1f(uTime,t/1000);if(uRes)gl.uniform2f(uRes,innerWidth,innerHeight);gl.drawArrays(gl.TRIANGLE_STRIP,0,4);requestAnimationFrame(loop)}
requestAnimationFrame(loop);
}else{document.body.innerHTML='<pre style="color:#aaa;padding:20px;white-space:pre-wrap">'+${JSON.stringify(file.code)}+'</pre>'}
<\/script></body></html>`
  }
  // Python / C# / C++ / other — show a styled, syntax-highlighted code viewer
  // with a header explaining why this file can't be rendered in the browser,
  // and a "Copy code" button + line numbers.
  const safeCode = file.code
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

  // Very small, dependency-free syntax highlighter: highlights keywords,
  // strings, comments, and numbers for C-family / Python. Output is escaped
  // first, then we wrap matches in <span> tags. We use placeholder tokens
  // to avoid double-highlighting inside strings/comments.
  const KEYWORDS = [
    'using','namespace','public','private','protected','internal','class','struct','interface','enum',
    'void','int','float','double','bool','string','var','let','const','static','readonly','override',
    'virtual','abstract','sealed','async','await','return','if','else','for','foreach','while','do',
    'switch','case','break','continue','new','this','base','null','true','false','in','out','ref',
    'def','import','from','as','with','lambda','None','True','False','elif','print','self','include',
    'define','template','typename','auto','constexpr','nullptr','unsigned','char','short','long',
  ]
  function highlight(src: string): string {
    // Step 1: pull out strings, comments, and numbers into placeholders so
    // keywords inside them aren't accidentally highlighted.
    const stash: string[] = []
    const place = (html: string) => { stash.push(html); return `\u0001${stash.length - 1}\u0002` }

    // Line comments (// ...) and (# ...) — also /* */ block comments.
    src = src.replace(/(\/\/[^\n]*|#[^\n]*)/g, m => place(`<span class="c-com">${m}</span>`))
    src = src.replace(/(\/\*[\s\S]*?\*\/)/g, m => place(`<span class="c-com">${m}</span>`))
    // Strings ("..." '...' `...`)
    src = src.replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g,
      m => place(`<span class="c-str">${m}</span>`))
    // Numbers
    src = src.replace(/\b(\d+\.?\d*[fFdDmM]?)\b/g, m => place(`<span class="c-num">${m}</span>`))
    // Keywords
    const kwRe = new RegExp(`\\b(${KEYWORDS.join('|')})\\b`, 'g')
    src = src.replace(kwRe, '<span class="c-kw">$1</span>')
    // Restore placeholders
    src = src.replace(/\u0001(\d+)\u0002/g, (_, i) => stash[Number(i)])
    return src
  }

  const highlighted = highlight(safeCode)
  // Add line numbers
  const lines = highlighted.split('\n')
  const numbered = lines
    .map((ln, i) => `<div class="ln"><span class="ln-no">${i + 1}</span><span class="ln-code">${ln || '&nbsp;'}</span></div>`)
    .join('')

  const langLabel = (() => {
    if (name.endsWith('.cs')) return 'C# · Unity / .NET'
    if (name.endsWith('.cpp') || name.endsWith('.cc') || name.endsWith('.cxx')) return 'C++'
    if (name.endsWith('.c')) return 'C'
    if (name.endsWith('.h') || name.endsWith('.hpp')) return 'Header'
    if (name.endsWith('.py')) return 'Python'
    if (name.endsWith('.java')) return 'Java'
    if (name.endsWith('.go')) return 'Go'
    if (name.endsWith('.rs')) return 'Rust'
    if (name.endsWith('.lua')) return 'Lua'
    if (name.endsWith('.gd')) return 'GDScript · Godot'
    return file.lang || 'Code'
  })()

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#0d1117;color:#c9d1d9;font-family:'SF Mono',ui-monospace,Consolas,Menlo,monospace;height:100vh;overflow:hidden;display:flex;flex-direction:column}
.hd{padding:14px 20px;background:linear-gradient(180deg,#161b22 0%,#0d1117 100%);border-bottom:1px solid #21262d;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-shrink:0}
.hd-l{display:flex;align-items:center;gap:10px;min-width:0}
.hd-ic{width:28px;height:28px;border-radius:6px;background:linear-gradient(135deg,#1f6feb 0%,#8957e5 100%);display:flex;align-items:center;justify-content:center;color:#fff;font-size:14px;font-weight:700;flex-shrink:0}
.hd-t{min-width:0}
.hd-n{color:#58a6ff;font-size:14px;font-weight:600;font-family:ui-monospace,Consolas,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hd-l2{color:#8b949e;font-size:11px;margin-top:2px}
.hd-b{padding:6px 12px;border-radius:6px;background:#21262d;border:1px solid #30363d;color:#c9d1d9;font-size:12px;cursor:pointer;font-family:inherit;flex-shrink:0;transition:all .15s}
.hd-b:hover{background:#30363d;border-color:#8b949e}
.note{padding:10px 20px;background:#161b22;border-bottom:1px solid #21262d;color:#8b949e;font-size:12px;display:flex;align-items:center;gap:8px;flex-shrink:0}
.note-ic{color:#d29922}
.code-wrap{flex:1;overflow:auto;padding:12px 0}
.ln{display:flex;align-items:flex-start}
.ln-no{width:48px;flex-shrink:0;text-align:right;padding:0 12px;color:#484f58;user-select:none;font-size:12px;line-height:1.6}
.ln-code{flex:1;padding-right:20px;white-space:pre;font-size:12px;line-height:1.6}
.c-kw{color:#ff7b72}
.c-str{color:#a5d6ff}
.c-com{color:#8b949e;font-style:italic}
.c-num{color:#79c0ff}
::-webkit-scrollbar{width:10px;height:10px}
::-webkit-scrollbar-track{background:#0d1117}
::-webkit-scrollbar-thumb{background:#30363d;border-radius:5px}
::-webkit-scrollbar-thumb:hover{background:#484f58}
</style></head>
<body>
<div class="hd">
  <div class="hd-l">
    <div class="hd-ic">&lt;/&gt;</div>
    <div class="hd-t">
      <div class="hd-n">${file.name}</div>
      <div class="hd-l2">${langLabel} · ${file.code.split('\n').length} lines</div>
    </div>
  </div>
  <button class="hd-b" onclick="navigator.clipboard&&navigator.clipboard.writeText(document.getElementById('raw').textContent)">Copy code</button>
</div>
<div class="note"><span class="note-ic">⚠</span><span>This file type runs inside a game engine (Unity / Unreal / Godot) — the browser can't execute it. Copy the code into your project, or ask the AI to also generate a web-previewable <strong>index.html</strong> version.</span></div>
<div class="code-wrap">${numbered}</div>
<pre id="raw" style="display:none">${safeCode}</pre>
</body></html>`
}

function FilePreviewDialog({ file, open, onOpenChange }: { file: ExtractedFile | null; open: boolean; onOpenChange: (v: boolean) => void }) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const iframeSrc = useMemo(() => {
    if (!file) return ''
    const html = buildPreviewHtml(file)
    return URL.createObjectURL(new Blob([html], { type: 'text/html' }))
  }, [file])

  useEffect(() => {
    return () => { if (iframeSrc) URL.revokeObjectURL(iframeSrc) }
  }, [iframeSrc])

  if (!file) return null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl w-[95vw] h-[85vh] p-0 flex flex-col bg-[#0a0a0a] border-white/[0.06]">
        <DialogHeader className="flex flex-row items-center justify-between p-3 pb-0 shrink-0">
          <DialogTitle className="text-sm font-medium flex items-center gap-2">
            <FileCode className="w-4 h-4 text-neutral-400" />
            {file.name}
          </DialogTitle>
        </DialogHeader>
        <div className="flex-1 mt-2 mx-3 mb-3 rounded-lg border border-white/[0.06] overflow-hidden bg-white relative">
          <iframe
            ref={iframeRef}
            src={iframeSrc}
            className="w-full h-full border-0"
            title={`Preview of ${file.name}`}
            onLoad={(e) => e.currentTarget.contentWindow?.focus()}
          />
          {/* Was a pointer-events-none label sitting on top of an iframe that
              covers 100% of this box — clicks on it (and everywhere else)
              fell straight through to the iframe, and a cross-document click
              inside an iframe can never bubble up to a parent onClick, so
              this "fix" could never actually fire. Now a real button. */}
          <button
            type="button"
            onClick={() => iframeRef.current?.contentWindow?.focus()}
            className="absolute top-1.5 right-1.5 px-2 py-0.5 rounded bg-black/60 hover:bg-black/80 text-white text-[10px] cursor-pointer transition-colors"
          >
            Click here first if keyboard controls don't respond
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ─── Combined preview for all files ─────────────────────────────────────────

function buildCombinedPreviewHtml(files: ExtractedFile[]): string {
  if (files.length === 0) return '<html><body><p style="color:#999;padding:20px">No files to preview</p></body></html>'
  if (files.length === 1) return buildPreviewHtml(files[0])

  // Separate files by type
  const htmlFiles = files.filter(f => f.name.toLowerCase().endsWith('.html') || f.name.toLowerCase().endsWith('.htm') || f.lang === 'html')
  const cssFiles = files.filter(f => f.name.toLowerCase().endsWith('.css') || f.lang === 'css')
  const jsFiles = files.filter(f =>
    f.name.toLowerCase().endsWith('.js') ||
    f.name.toLowerCase().endsWith('.jsx') ||
    f.name.toLowerCase().endsWith('.ts') ||
    f.name.toLowerCase().endsWith('.tsx') ||
    f.lang === 'javascript' ||
    f.lang === 'typescript'
  )
  const otherFiles = files.filter(f => !htmlFiles.includes(f) && !cssFiles.includes(f) && !jsFiles.includes(f))

  // If we have an HTML file, inject CSS and JS into it
  if (htmlFiles.length > 0) {
    let html = htmlFiles[0].code

    // Inject CSS into <head> or before </body>
    if (cssFiles.length > 0) {
      const cssContent = cssFiles.map(f => `/* ${f.name} */\n${f.code}`).join('\n\n')
      const cssTag = `<style>\n${cssContent}\n</style>`
      if (html.includes('</head>')) {
        html = html.replace('</head>', `${cssTag}\n</head>`)
      } else if (html.includes('</body>')) {
        html = html.replace('</body>', `${cssTag}\n</body>`)
      } else {
        html = cssTag + '\n' + html
      }
    }

    // Inject JS before </body>
    if (jsFiles.length > 0) {
      // Filter out JS files that are already embedded in the HTML (check by looking for script tags)
      const jsToInject = jsFiles.filter(jf => {
        // Skip if this JS code is already inside a <script> tag in the HTML
        const snippet = jf.code.substring(0, 80).replace(/\s+/g, '')
        const htmlStripped = html.replace(/\s+/g, '')
        return !htmlStripped.includes(snippet)
      })

      if (jsToInject.length > 0) {
        const jsContent = jsToInject.map(f => `// ${f.name}\n${f.code}`).join('\n\n')
        const jsTag = `<script>\n${jsContent}\n<\/script>`
        if (html.includes('</body>')) {
          html = html.replace('</body>', `${jsTag}\n</body>`)
        } else {
          html += '\n' + jsTag
        }
      }
    }

    return html
  }

  // No HTML file — build a combined page from CSS + JS
  const cssBlock = cssFiles.length > 0
    ? `<style>\n${cssFiles.map(f => `/* ${f.name} */\n${f.code}`).join('\n\n')}\n</style>`
    : ''
  const jsBlock = jsFiles.length > 0
    ? `<script>\n${jsFiles.map(f => `// ${f.name}\n${f.code}`).join('\n\n')}\n<\/script>`
    : ''

  // If there are shader/other files, show them as a reference panel
  let extraInfo = ''
  if (otherFiles.length > 0) {
    const listed = otherFiles.map(f =>
      `<details><summary style="cursor:pointer;color:#58a6ff;font-size:13px;margin:8px 0">${f.name}</summary><pre style="background:#161b22;padding:12px;border-radius:6px;overflow-x:auto;font-size:12px;color:#c9d1d9;margin-top:4px">${f.code.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</pre></details>`
    ).join('\n')
    extraInfo = `<div style="margin-top:16px;padding:16px;background:#0d1117;border-radius:8px;border:1px solid #21262d"><h3 style="color:#8b949e;font-size:12px;margin:0 0 8px">Additional files (${otherFiles.length})</h3>${listed}</div>`
  }

  // Same reasoning as the single-file JS wrapper: game scripts often assume
  // a <canvas id="gameCanvas"> already exists, and errors should be visible
  // instead of leaving a silent blank page.
  const errorHandlerScript = jsFiles.length > 0
    ? `<script>
window.onerror = function(msg, src, line, col) {
  var el = document.getElementById('trident-err');
  if (el) { el.style.display = 'block'; el.textContent = 'Preview error: ' + msg + ' (line ' + line + ', col ' + col + ')\\n\\nThis usually means the code expects something the combined preview doesn\\'t provide (e.g. a missing element id or asset). Ask the AI to fix or explain this error.'; }
  return true;
};
// Keyboard controls need this document/window to actually have focus, which
// isn't automatic inside an iframe. Focus on load AND on first interaction.
window.addEventListener('load', function() { window.focus(); var c = document.getElementById('gameCanvas'); if (c) c.focus(); });
document.addEventListener('click', function() { window.focus(); var c = document.getElementById('gameCanvas'); if (c) c.focus(); });
<\/script>`
    : ''

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8">
${cssBlock}
<style>canvas{display:block;margin:0 auto;background:#000;max-width:100%}#trident-err{display:none;position:fixed;inset:0;padding:20px;background:#1a0000;color:#ff8a8a;font-family:ui-monospace,Consolas,monospace;font-size:12px;white-space:pre-wrap;overflow:auto;z-index:9999}</style>
</head>
<body style="margin:0;background:#111;color:#eee;font-family:system-ui,sans-serif">
${jsFiles.length > 0 ? '<canvas id="gameCanvas" width="960" height="540" tabindex="0"></canvas><div id="trident-err"></div>' : ''}
${errorHandlerScript}
${jsBlock}
${extraInfo}
</body></html>`
}

function PreviewAllDialog({ files, open, onOpenChange }: { files: ExtractedFile[]; open: boolean; onOpenChange: (v: boolean) => void }) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const iframeSrc = useMemo(() => {
    if (files.length === 0) return ''
    const html = buildCombinedPreviewHtml(files)
    return URL.createObjectURL(new Blob([html], { type: 'text/html' }))
  }, [files])

  useEffect(() => {
    return () => { if (iframeSrc) URL.revokeObjectURL(iframeSrc) }
  }, [iframeSrc])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-6xl w-[97vw] h-[92vh] p-0 flex flex-col bg-[#0a0a0a] border-white/[0.06]">
        <DialogHeader className="flex flex-row items-center justify-between p-3 pb-0 shrink-0">
          <DialogTitle className="text-sm font-medium flex items-center gap-2">
            <Layers className="w-4 h-4 text-blue-400" />
            Preview All
            <span className="text-neutral-600 font-normal ml-1">{files.length} file{files.length !== 1 ? 's' : ''} combined</span>
          </DialogTitle>
        </DialogHeader>
        <div className="flex-1 mt-2 mx-3 mb-3 rounded-lg border border-white/[0.06] overflow-hidden bg-white relative">
          <iframe
            ref={iframeRef}
            src={iframeSrc}
            className="w-full h-full border-0"
            title="Combined preview of all files"
            onLoad={(e) => e.currentTarget.contentWindow?.focus()}
          />
          {/* Was a pointer-events-none label on top of a 100%-size iframe —
              unreachable by any real click. Now a real button. */}
          <button
            type="button"
            onClick={() => iframeRef.current?.contentWindow?.focus()}
            className="absolute top-1.5 right-1.5 px-2 py-0.5 rounded bg-black/60 hover:bg-black/80 text-white text-[10px] cursor-pointer transition-colors"
          >
            Click here first if keyboard controls don't respond
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ─── Chat message ────────────────────────────────────────────────────────────

// Returns true if a file can be rendered live in the browser preview iframe.
function isWebPreviewable(file: ExtractedFile): boolean {
  const n = file.name.toLowerCase()
  return (
    n.endsWith('.html') ||
    n.endsWith('.htm') ||
    n.endsWith('.css') ||
    n.endsWith('.js') ||
    n.endsWith('.jsx') ||
    n.endsWith('.ts') ||
    n.endsWith('.tsx') ||
    n.endsWith('.glsl') ||
    n.endsWith('.hlsl') ||
    n.endsWith('.vert') ||
    n.endsWith('.frag') ||
    n.endsWith('.shader') ||
    file.lang === 'html' ||
    file.lang === 'css' ||
    file.lang === 'javascript' ||
    file.lang === 'typescript' ||
    (file.lang ?? '').includes('glsl') ||
    (file.lang ?? '').includes('hlsl')
  )
}

function ChatMessage({ message, onFollowUp, onSwitchModel, onRegenerate }: { message: Message; onFollowUp?: (prompt: string) => void; onSwitchModel?: (originalText: string) => void; onRegenerate?: () => void }) {
  const isUser = message.role === 'user'
  const isTritosMessage = !!message.tritosMode
  const agentInfo = message.agent ? (GROQ_AGENTS.find((a) => a.key === message.agent) || AGENTS.find((a) => a.key === message.agent)) : null
  const [showRaw, setShowRaw] = useState(false)
  const [copied, setCopied] = useState(false)
  const [previewFile, setPreviewFile] = useState<ExtractedFile | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)

  const { thinking: msgThinking, content: msgContent } = useMemo(() => !isUser ? parseThinking(message.content) : { thinking: '', content: message.content }, [message.content, isUser])
  // v16.3: Skip file extraction while the message is still streaming in —
  // partial code blocks would otherwise flicker the file UI as they grow.
  const files = useMemo(() => (!isUser && !message.streaming) ? extractFiles(msgContent) : [], [msgContent, isUser, message.streaming])
  // If we have files but NONE of them are previewable in-browser, show a
  // "Generate Web Preview" button so the user can ask the AI to also produce
  // an HTML version they can actually see.
  const hasOnlyNonWebFiles = files.length > 0 && !files.some(isWebPreviewable)

  const handlePreview = (file: ExtractedFile) => {
    setPreviewFile(file)
    setPreviewOpen(true)
  }

  const handleCopy = () => {
    navigator.clipboard.writeText(message.content)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleWebPreview = () => {
    if (!onFollowUp) return
    onFollowUp('Now also generate a single self-contained **index.html** file (with inline <style> and <script>) that visually demonstrates / previews the code above. Make it look polished and interactive so I can see what it does in the browser.')
  }

  if (message.needsModelSwitch) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        className="flex gap-3 px-4 py-3"
      >
        <div className="shrink-0 mt-0.5">
          <AgentAvatar useTritos={message.modelTrack === 'tritos'} />
        </div>
        <div className="flex-1 min-w-0 max-w-xl">
          <div className="px-3 py-2.5 rounded-lg bg-amber-50 border border-amber-200 flex flex-col gap-2">
            <div className="flex items-center gap-2 text-amber-700 text-[13px] font-medium">
              <span>⚠️</span>
              <span>{message.content}</span>
            </div>
            {message.canSwitchToOpenRouter ? (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => onSwitchModel?.(message.originalUserText || '')}
                  className="px-3 py-1.5 rounded-md bg-amber-100 hover:bg-amber-200 text-amber-800 text-xs font-medium transition-colors"
                >
                  Switch to backup model & retry
                </button>
                <span className="text-[11px] text-amber-600/80">Uses OpenRouter instead of Groq for this reply</span>
              </div>
            ) : (
              <span className="text-[11px] text-amber-600/80">No backup model is configured — please wait a minute and try again.</span>
            )}
          </div>
        </div>
      </motion.div>
    )
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      className="flex gap-3 px-4 py-3"
    >
      {!isUser && (
        <div className="shrink-0 mt-0.5">
          <AgentAvatar useTritos={isTritosMessage} />
        </div>
      )}
      <div className={`flex-1 min-w-0 ${isUser ? 'flex justify-end' : ''}`}>
        {!isUser && agentInfo && (
          <div className="flex items-center gap-2 mb-1">
            <span className="text-xs font-medium text-foreground/80">{agentInfo.name}</span>
          </div>
        )}
        <div className={isUser ? 'max-w-[80%]' : 'max-w-none'}>
          {isUser ? (
            <p className="text-sm text-foreground whitespace-pre-wrap leading-relaxed">{message.content}</p>
          ) : showRaw ? (
            <pre className="text-xs text-foreground/70 whitespace-pre-wrap bg-muted p-3 rounded-lg border border-border max-h-96 overflow-auto">{msgContent}</pre>
          ) : (
            <div className="prose-claude max-w-none">
              {message.searchUsed && (
                <div className="flex items-center gap-1.5 mb-2 text-[11px] text-muted-foreground">
                  <Globe className="w-3 h-3 shrink-0" />
                  <span>Searched the web{message.searchEngine ? ` via ${message.searchEngine}` : ''}</span>
                </div>
              )}
              {msgThinking && <ThinkingBlock thinking={msgThinking} />}
              {/* v16.3: Persisted reasoning trace captured during generation */}
              {!msgThinking && message.thinking && <ThinkingBlock thinking={message.thinking} />}
              {/* v16.3: Streaming message — show a typing cursor */}
              {message.streaming && !msgContent && (
                <div className="flex items-center gap-1.5 py-1">
                  <div className="typing-dot w-1.5 h-1.5 rounded-full bg-primary" />
                  <div className="typing-dot w-1.5 h-1.5 rounded-full bg-primary" />
                  <div className="typing-dot w-1.5 h-1.5 rounded-full bg-primary" />
                </div>
              )}
              <ReactMarkdown
                components={{
                  pre: ({ children }) => <pre>{children}</pre>,
                  code: ({ children, className }) => {
                    const isInline = !className
                    return isInline ? (
                      <code>{children}</code>
                    ) : (
                      <code>{children}</code>
                    )
                  },
                }}
              >
                {msgContent}
              </ReactMarkdown>
            </div>
          )}
        </div>
        {!isUser && (
          <div className="mt-2">
            {files.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mb-1.5">
                {files.map((file, i) => (
                  <div
                    key={i}
                    className={`flex items-center gap-1.5 px-2 py-1 rounded-md bg-card border text-foreground/70 ${file.truncated ? 'border-amber-400/40' : 'border-border'}`}
                    title={file.truncated ? 'Response was cut off before this file finished generating — code may be incomplete' : undefined}
                  >
                    <FileCode className="w-3 h-3 shrink-0 text-muted-foreground" />
                    <span className="text-[10px] font-mono truncate max-w-[140px]">{file.name}</span>
                    {file.truncated && (
                      <span className="text-[9px] text-amber-600 font-medium shrink-0">cut off</span>
                    )}
                    <button
                      onClick={() => handlePreview(file)}
                      className="text-[10px] text-primary hover:text-primary/80 transition-colors ml-0.5 shrink-0"
                    >
                      Preview
                    </button>
                    {file.truncated && onFollowUp && (
                      <button
                        onClick={() => onFollowUp(`The **${file.name}** file got cut off before it finished. Please continue it from exactly where it left off — output only the remaining code needed to complete that same file, in a single code block.`)}
                        className="text-[10px] text-amber-600 hover:text-amber-700 transition-colors ml-0.5 shrink-0"
                      >
                        Continue
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

              {files.some(f => f.truncated) && onFollowUp && (
                <div className="mt-2 flex items-center gap-2 px-3 py-2 rounded-lg border border-amber-400/40 bg-amber-50/10">
                  <span className="text-xs text-amber-600 font-medium">Single prompt limit reached.</span>
                  <button
                    onClick={() => onFollowUp('continue')}
                    className="px-3 py-1 rounded-md bg-amber-500 hover:bg-amber-600 text-white text-xs font-medium transition-colors"
                  >
                    Continue?
                  </button>
                </div>
              )}
            <div className="flex items-center gap-1">
              <button onClick={handleCopy} className="text-muted-foreground hover:text-foreground transition-colors p-1" title="Copy">
                {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
              </button>
              <button onClick={() => setShowRaw(!showRaw)} className="text-muted-foreground hover:text-foreground transition-colors p-1" title={showRaw ? 'Formatted' : 'Raw'}>
                {showRaw ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
              </button>
              {onRegenerate && (
                <button onClick={onRegenerate} className="text-muted-foreground hover:text-foreground transition-colors p-1" title="Regenerate response">
                  <RotateCcw className="w-3 h-3" />
                </button>
              )}
              {files.length > 0 && (
                <button onClick={() => downloadFilesAsZip(files)} className="text-muted-foreground hover:text-foreground transition-colors p-1 flex items-center gap-1" title="Download all files">
                  <Download className="w-3 h-3" />
                  <span className="text-[10px]">{files.length} file{files.length > 1 ? 's' : ''}</span>
                </button>
              )}
              {hasOnlyNonWebFiles && onFollowUp && (
                <button
                  onClick={handleWebPreview}
                  className="ml-1 flex items-center gap-1 px-2 py-1 rounded-md bg-primary/10 border border-primary/30 text-primary hover:bg-primary/20 hover:border-primary/50 transition-colors"
                  title="Ask the AI to also produce a browser-viewable HTML version"
                >
                  <Play className="w-3 h-3" />
                  <span className="text-[10px] font-medium">Generate Web Preview</span>
                </button>
              )}
            </div>
            <FilePreviewDialog file={previewFile} open={previewOpen} onOpenChange={setPreviewOpen} />
          </div>
        )}
      </div>
    </motion.div>
  )
}

// ─── Connection settings panel ───────────────────────────────────────────────

function ConnectionSettings({ compact = false }: { compact?: boolean }) {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'servers' | 'key' | 'ollama'>('servers')
  const [customKey, setCustomKey] = useState('')
  const [ollamaUrl, setOllamaUrlState] = useState('')
  const [showKey, setShowKey] = useState(false)

  useEffect(() => {
    if (open) {
      setCustomKey(getGroqKey() || '')
      setOllamaUrlState(getOllamaUrl())
    }
  }, [open])

  const activeServer = getActiveServer()

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        {compact ? (
          <button className="w-9 h-9 flex items-center justify-center rounded-lg hover:bg-accent transition-colors text-muted-foreground hover:text-foreground" title="Connection Settings">
            <Settings className="w-[18px] h-[18px]" />
          </button>
        ) : (
          <Button variant="ghost" size="icon" className="text-muted-foreground hover:text-foreground">
            <Settings className="w-4 h-4" />
          </Button>
        )}
      </SheetTrigger>
      <SheetContent side="right" className="w-80 p-0 bg-card border-border">
        <SheetHeader className="p-4 pb-0">
          <SheetTitle className="text-sm">Connection Settings</SheetTitle>
        </SheetHeader>
        <div className="p-4 space-y-4">
          <div className="flex gap-1 bg-muted rounded-lg p-1">
            {(['servers', 'key', 'ollama'] as const).map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={`flex-1 text-xs py-1.5 rounded-md transition-colors ${
                  tab === t ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {t === 'servers' ? 'Servers' : t === 'key' ? 'Custom Key' : 'Ollama'}
              </button>
            ))}
          </div>

          {tab === 'servers' && (
            <div className="space-y-2">
              <button
                onClick={() => { setActiveServer('auto') }}
                className={`w-full text-left px-3 py-2.5 rounded-lg border transition-colors ${
                  !(typeof window !== 'undefined' && localStorage.getItem('trident_server_id'))
                    ? 'border-primary/30 bg-primary/5'
                    : 'border-border hover:bg-accent'
                }`}
              >
                <div className="text-xs font-medium text-foreground">Auto (Recommended)</div>
                <div className="text-[10px] text-muted-foreground mt-0.5">Round-robin across all servers</div>
              </button>
              {GROQ_SERVERS.map((s: GroqServer) => (
                <button
                  key={s.id}
                  onClick={() => setActiveServer(s.id)}
                  className={`w-full text-left px-3 py-2.5 rounded-lg border transition-colors ${
                    activeServer.id === s.id
                      ? 'border-primary/30 bg-primary/5'
                      : 'border-border hover:bg-accent'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-foreground">{s.name}</span>
                    {activeServer.id === s.id && (
                      <span className="text-[9px] text-green-600 font-medium">Active</span>
                    )}
                  </div>
                  <div className="text-[10px] text-muted-foreground mt-0.5">~{s.maxUsers} users capacity</div>
                </button>
              ))}
            </div>
          )}

          {tab === 'key' && (
            <div className="space-y-3">
              <p className="text-[11px] text-muted-foreground">
                Override with your own Groq API key. Leaves server keys untouched.
              </p>
              <div className="relative">
                <input
                  type={showKey ? 'text' : 'password'}
                  value={customKey}
                  onChange={(e) => { setCustomKey(e.target.value); setGroqKey(e.target.value) }}
                  placeholder="gsk_..."
                  className="w-full bg-muted border border-border rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:border-primary/40"
                />
                <button onClick={() => setShowKey(!showKey)} className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                  {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>
          )}

          {tab === 'ollama' && (
            <div className="space-y-3">
              <p className="text-[11px] text-muted-foreground">
                Connect to a local Ollama instance. Requires Ollama running on your machine.
              </p>
              <input
                value={ollamaUrl}
                onChange={(e) => { setOllamaUrlState(e.target.value); setOllamaUrl(e.target.value) }}
                placeholder="http://localhost:11434"
                className="w-full bg-muted border border-border rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:border-primary/40"
              />
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}

// ─── Conversation list item (rename + delete) ────────────────────────────────

function ConversationListItem({
  conversation,
  active,
  onSelect,
}: {
  conversation: Conversation
  active: boolean
  onSelect: () => void
}) {
  const { renameConversation, deleteConversation } = useAppStore()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(conversation.title)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [editing])

  const startRename = () => {
    setDraft(conversation.title)
    setEditing(true)
  }

  const commitRename = () => {
    const trimmed = draft.trim()
    if (trimmed && trimmed !== conversation.title) {
      renameConversation(conversation.id, trimmed)
    }
    setEditing(false)
  }

  if (editing) {
    return (
      <div className="flex items-center gap-1 px-2 py-1">
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); commitRename() }
            if (e.key === 'Escape') { e.preventDefault(); setEditing(false) }
          }}
          onBlur={commitRename}
          maxLength={80}
          className="flex-1 min-w-0 text-xs bg-muted border border-primary/40 rounded-md px-2 py-1.5 text-foreground focus:outline-none"
        />
      </div>
    )
  }

  if (confirmingDelete) {
    return (
      <div className="flex items-center gap-1.5 px-3 py-2 rounded-md text-xs bg-destructive/10 border border-destructive/30">
        <span className="flex-1 min-w-0 truncate text-destructive-foreground/90">Delete "{conversation.title}"?</span>
        <button
          onClick={() => { deleteConversation(conversation.id); setConfirmingDelete(false) }}
          className="shrink-0 text-[10px] font-medium px-2 py-1 rounded bg-destructive text-destructive-foreground hover:opacity-90"
        >
          Delete
        </button>
        <button
          onClick={() => setConfirmingDelete(false)}
          className="shrink-0 p-1 text-muted-foreground hover:text-foreground"
          title="Cancel"
        >
          <XIcon className="w-3 h-3" />
        </button>
      </div>
    )
  }

  return (
    <div
      className={`group w-full flex items-center gap-2 rounded-md text-xs transition-colors overflow-hidden ${
        active ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'
      }`}
    >
      <button onClick={onSelect} className="flex-1 min-w-0 flex items-center gap-2 px-3 py-2 text-left overflow-hidden">
        <MessageSquare className="w-3 h-3 shrink-0" />
        <span className="truncate">{conversation.title}</span>
      </button>
      <div className="hidden group-hover:flex items-center gap-0.5 pr-1.5 shrink-0">
        <button
          onClick={(e) => { e.stopPropagation(); startRename() }}
          className="p-1 rounded hover:bg-background/60 text-muted-foreground hover:text-foreground"
          title="Rename"
        >
          <Pencil className="w-3 h-3" />
        </button>
        <button
          onClick={(e) => { e.stopPropagation(); setConfirmingDelete(true) }}
          className="p-1 rounded hover:bg-background/60 text-muted-foreground hover:text-destructive"
          title="Delete"
        >
          <Trash2 className="w-3 h-3" />
        </button>
      </div>
    </div>
  )
}

// ─── Sidebar content ─────────────────────────────────────────────────────────

function SidebarContent({ onClose }: { onClose?: () => void }) {
  const {
    conversations,
    activeConversationId,
    setActiveConversation,
    createConversation,
    setView,
    tokensUsed,
    tokenLimit,
  } = useAppStore()

  const pct = tokenLimit > 0 ? Math.min((tokensUsed / tokenLimit) * 100, 100) : 0

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="p-4 shrink-0">
        <Button
          variant="outline"
          className="w-full justify-start gap-2 border-border text-xs hover:bg-accent hover:text-foreground bg-card"
          onClick={() => { createConversation(); onClose?.() }}
        >
          <Plus className="w-3.5 h-3.5" /> New Chat
        </Button>
      </div>

      <ScrollArea className="flex-1 min-h-0 px-2">
        <div className="space-y-0.5 pb-2">
          {conversations.map((c) => (
            <ConversationListItem
              key={c.id}
              conversation={c}
              active={c.id === activeConversationId}
              onSelect={() => { setActiveConversation(c.id); onClose?.() }}
            />
          ))}
        </div>
      </ScrollArea>

      <div className="p-4 border-t border-border space-y-3 shrink-0">
        <div>
          <div className="flex justify-between text-[11px] mb-1.5">
            <span className="text-muted-foreground">Tokens</span>
            <span className="text-muted-foreground font-mono">
              {formatTokens(tokensUsed)} / {formatTokens(tokenLimit)}
            </span>
          </div>
          <div className="h-1 bg-muted rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${pct > 80 ? 'bg-destructive' : 'bg-primary'}`}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>

        <Separator className="bg-border" />

        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-start gap-2 text-muted-foreground hover:text-foreground text-xs"
          onClick={() => { window.location.href = '/' }}
        >
          <Plus className="w-3.5 h-3.5" /> New Chat
        </Button>
      </div>
    </div>
  )
}

// ─── Model + Scale picker (Normal vs Tritos, each independently scalable) ───

const NORMAL_SCALES: NormalScale[] = ['draft', 'standard', 'extended', 'ultra']
const TRITOS_SCALES: TritosScale[] = ['standard', 'extended', 'ultra']

function ModelScalePicker({ compact = false }: { compact?: boolean }) {
  const { modelChoice, setModelChoice, normalScale, setNormalScale, tritosScale, setTritosScale } = useAppStore()
  const isTritos = modelChoice === 'tritos'
  const activeScale = isTritos ? tritosScale : normalScale

  if (compact) {
    // Compact mode: single dropdown-style pill showing model + scale
    return (
      <div className="flex items-center gap-1.5">
        <button
          onClick={() => setModelChoice(isTritos ? 'normal' : 'tritos')}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg hover:bg-accent transition-colors text-xs text-foreground/70 hover:text-foreground"
          title={`Switch to ${isTritos ? 'Normal' : 'Tritos'}`}
        >
          {isTritos ? (
            <Image src="/trident-logo-purple.png" alt="" width={14} height={14} quality={100} className="w-3.5 h-3.5 object-contain" />
          ) : (
            <Image src="/trident-logo.png" alt="" width={14} height={14} quality={100} className="w-3.5 h-3.5 object-contain" />
          )}
          <span className="font-medium">{isTritos ? 'Tritos' : 'Normal'}</span>
          <ChevronDown className="w-2.5 h-2.5 opacity-50" />
        </button>
        <div className="flex items-center gap-0.5">
          {(isTritos ? TRITOS_SCALES : NORMAL_SCALES).map((s) => {
            const active = s === activeScale
            const label = isTritos ? getTritosScaleLabel(s as TritosScale) : getNormalScaleLabel(s as NormalScale)
            return (
              <button
                key={s}
                onClick={() => isTritos ? setTritosScale(s as TritosScale) : setNormalScale(s as NormalScale)}
                className={`px-2 py-1 rounded-md text-[11px] font-medium transition-colors ${
                  active
                    ? isTritos
                      ? 'bg-purple-500/10 text-purple-400'
                      : 'bg-primary/10 text-primary'
                    : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                }`}
              >
                {label}
              </button>
            )
          })}
        </div>
      </div>
    )
  }

  return (
    <div className="max-w-3xl mx-auto w-full flex flex-col gap-2">
      {/* Model toggle */}
      <div className="flex items-center gap-1.5 p-0.5 rounded-lg bg-muted border border-border w-fit">
        <button
          onClick={() => setModelChoice('normal')}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${!isTritos ? 'bg-primary/15 text-primary' : 'text-muted-foreground hover:text-foreground'}`}
        >
          <Sparkles className="w-3 h-3" />
          Normal
        </button>
        <button
          onClick={() => setModelChoice('tritos')}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${isTritos ? 'bg-purple-500/15 text-purple-400' : 'text-muted-foreground hover:text-foreground'}`}
        >
          <Image src="/trident-logo-purple.png" alt="" width={14} height={14} quality={100} className="w-3.5 h-3.5 object-contain" />
          Tritos
        </button>
      </div>

      {/* Scale selector */}
      <div className="flex items-center gap-1.5">
        {(isTritos ? TRITOS_SCALES : NORMAL_SCALES).map((s) => {
          const active = s === activeScale
          const label = isTritos ? getTritosScaleLabel(s as TritosScale) : getNormalScaleLabel(s as NormalScale)
          return (
            <button
              key={s}
              onClick={() => isTritos ? setTritosScale(s as TritosScale) : setNormalScale(s as NormalScale)}
              className={`px-2.5 py-1 rounded-md text-[10px] font-medium transition-colors border ${
                active
                  ? isTritos
                    ? 'bg-purple-500/10 border-purple-500/30 text-purple-400'
                    : 'bg-primary/10 border-primary/30 text-primary'
                  : 'border-border text-muted-foreground hover:text-foreground'
              }`}
            >
              {label}
            </button>
          )
        })}
      </div>

      {isTritos && (
        <div className="px-2.5 py-2 rounded-lg bg-purple-500/5 border border-purple-500/20 flex items-center gap-2">
          <Image
            src="/trident-logo-purple.png"
            alt="Tritos"
            width={28}
            height={28}
            quality={100}
            className="w-7 h-7 shrink-0 object-contain"
          />
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[10px] font-semibold text-purple-400 leading-tight">
              Tritos Mode Active — {getTritosScaleLabel(tritosScale)}
            </span>
            <span className="text-[9px] text-purple-400/70 leading-tight">
              Playtests every output · Upgrades prompts · Questions its own assumptions
              {tritosScale === 'ultra' && ' · Runs an adversarial edge-case pass too'}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Pricing / Subscription dialog ───────────────────────────────────────────

function PricingDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const tiers = [
    {
      name: 'Free',
      price: '$0',
      period: 'forever',
      tagline: 'For hobbyists & students',
      features: [
        'All 5 specialist agents',
        'Normal + Tritos models',
        'Standard scale (Draft → Ultra)',
        'Chat history (saved locally)',
        'Community support',
      ],
      cta: 'Current Plan',
      ctaDisabled: true,
      highlighted: false,
    },
    {
      name: 'Hobby',
      price: '$4',
      period: '/month',
      tagline: 'For indie devs',
      features: [
        'Everything in Free',
        'Priority queue (faster responses)',
        'Larger context window',
        'More fix passes on Ultra',
        'No rate limits',
        'Email support',
      ],
      cta: 'Upgrade to Hobby',
      ctaDisabled: false,
      highlighted: true,
    },
    {
      name: 'Pro',
      price: '$8',
      period: '/month',
      tagline: 'For power users',
      features: [
        'Everything in Hobby',
        'Team workspaces (coming soon)',
        'API access (coming soon)',
        'Cross-device sync',
        'Export conversations (JSON, MD)',
        'Priority support',
      ],
      cta: 'Upgrade to Pro',
      ctaDisabled: false,
      highlighted: false,
    },
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl bg-card border-border">
        <DialogHeader>
          <DialogTitle className="text-lg font-semibold text-foreground flex items-center gap-2">
            <Image src="/trident-logo.png" alt="" width={24} height={24} quality={100} className="w-6 h-6 object-contain" />
            Subscription & Pricing
          </DialogTitle>
        </DialogHeader>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mt-4">
          {tiers.map((tier) => (
            <div
              key={tier.name}
              className={`relative rounded-xl border p-4 flex flex-col ${
                tier.highlighted
                  ? 'border-primary/40 bg-primary/5'
                  : 'border-border bg-background'
              }`}
            >
              {tier.highlighted && (
                <span className="absolute -top-2 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-full bg-primary text-primary-foreground text-[10px] font-semibold">
                  POPULAR
                </span>
              )}
              <h3 className="text-sm font-semibold text-foreground mb-0.5">{tier.name}</h3>
              <p className="text-[11px] text-muted-foreground mb-3">{tier.tagline}</p>
              <div className="flex items-baseline gap-1 mb-4">
                <span className="text-2xl font-bold text-foreground">{tier.price}</span>
                <span className="text-xs text-muted-foreground">{tier.period}</span>
              </div>
              <ul className="space-y-1.5 mb-4 flex-1">
                {tier.features.map((f, i) => (
                  <li key={i} className="flex items-start gap-1.5 text-[11px] text-foreground/80">
                    <Check className="w-3 h-3 text-primary mt-0.5 shrink-0" />
                    <span>{f}</span>
                  </li>
                ))}
              </ul>
              <button
                disabled={tier.ctaDisabled}
                className={`w-full py-2 rounded-lg text-xs font-medium transition-colors ${
                  tier.ctaDisabled
                    ? 'bg-muted text-muted-foreground cursor-default'
                    : tier.highlighted
                    ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                    : 'bg-accent text-foreground hover:bg-accent/80'
                }`}
              >
                {tier.cta}
              </button>
            </div>
          ))}
        </div>
        <p className="text-[11px] text-muted-foreground text-center mt-4">
          Core features remain free forever. Paid tiers support development and add power features.
        </p>
      </DialogContent>
    </Dialog>
  )
}

// ─── Main chat view ──────────────────────────────────────────────────────────

export function ChatView() {
  const [input, setInput] = useState('')
  const [queueUpdate, setQueueUpdate] = useState<QueueUpdate | null>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // Rotating welcome message — picks one randomly on each page load, like Claude
  const welcomeMessage = useMemo(() => {
    const messages = [
      'What are you building?',
      'What will you create today?',
      'Ready to build something great?',
      'Let\'s make something awesome.',
      'What\'s your next project?',
      'Build. Test. Ship.',
      'What game will you make?',
      'Start building your vision.',
    ]
    return messages[Math.floor(Math.random() * messages.length)]
  }, [])

  const {
    conversations,
    activeConversationId,
    addMessage,
    createConversation,
    truncateMessagesFrom,
    isGenerating,
    setIsGenerating,
    progressStage,
    setProgressStage,
    progressPercent,
    setProgressPercent,
    isSearching,
    setIsSearching,
    activeAgent,
    setActiveAgent,
    addTokens,
    sidebarOpen,
    setSidebarOpen,
    modelChoice,
    normalScale,
    tritosScale,
    setView,
    // ─── Live reasoning/answer stream (v16.3) ──────────────────────────────
    liveThinking,
    setLiveThinking,
    appendLiveThinking,
    liveAnswerMessageId,
    setLiveAnswerMessageId,
    appendLiveAnswer,
  } = useAppStore()

  const [previewAllOpen, setPreviewAllOpen] = useState(false)
  const [pricingOpen, setPricingOpen] = useState(false)

  const activeConversation = conversations.find((c) => c.id === activeConversationId)
  const messages = activeConversation?.messages || []

  // Collect ALL files from ALL assistant messages in this conversation
  const allConversationFiles = useMemo(() => {
    const allFiles: ExtractedFile[] = []
    for (const msg of messages) {
      if (msg.role === 'assistant' && !msg.content.startsWith('⚠️')) {
        allFiles.push(...extractFiles(msg.content))
      }
    }
    // Deduplicate by filename (keep latest version)
    const seen = new Map<string, ExtractedFile>()
    for (const f of allFiles) {
      seen.set(f.name.toLowerCase(), f)
    }
    return Array.from(seen.values())
  }, [messages])

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length, isGenerating])

  const handleSubmit = async (eOrText?: FormEvent | string, retryOpts?: { forceOpenRouterSpecialist?: boolean; isRegenerate?: boolean }) => {
    // This handler accepts either a FormEvent (from the form's onSubmit) or
    // a plain string (from a follow-up button like "Generate Web Preview").
    // That way ChatMessage children can trigger a new turn with a specific
    // prompt without needing their own input state.
    if (eOrText && typeof eOrText === 'object') {
      eOrText.preventDefault()
    }
    const text = (typeof eOrText === 'string' ? eOrText : input).trim()
    if (!text || isGenerating) return

    let convId = activeConversationId
    if (!convId) convId = createConversation()

    // Retries (after a "switch backend?" prompt) and regenerations resend
    // the same user turn — don't add a duplicate user message bubble for those.
    if (!retryOpts?.forceOpenRouterSpecialist && !retryOpts?.isRegenerate) {
      const userMsg: Message = {
        id: `msg-${Date.now()}`,
        role: 'user',
        content: text,
        timestamp: Date.now(),
      }
      addMessage(convId, userMsg)
    }
    // Only clear the visible input box if the user submitted from it.
    if (typeof eOrText !== 'string') {
      setInput('')
      if (textareaRef.current) textareaRef.current.style.height = 'auto'
    }

    setIsGenerating(true)
    setLiveThinking('')

    // Generate a requestId to correlate progress events with the pipeline
    const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

    // v16.3: Add a placeholder assistant message so streamed answer chunks
    // have a real bubble to render into progressively. Marked `streaming: true`
    // so the UI can show a cursor/typing indicator on it while chunks arrive.
    const streamMsgId = `msg-stream-${Date.now()}`
    setLiveAnswerMessageId(streamMsgId)
    addMessage(convId, {
      id: streamMsgId,
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      agent: activeAgent || undefined,
      tritosMode: modelChoice === 'tritos',
      streaming: true,
    })

    // v16.2: Use sendChatGroq() directly (like v15 — proven to work).
    // Progress updates are polled in parallel via /api/stream?requestId=...
    // This avoids the broken /api/stream POST→internal-fetch-to-queue/join
    // chain that caused "fetch failed" errors in v16/v16.1.

    // Start progress polling in parallel with the chat request
    let progressPollingDone = false
    void (async () => {
      let pollIndex = 0
      while (!progressPollingDone) {
        try {
          const res = await fetch(`/api/stream?requestId=${encodeURIComponent(requestId)}&afterIndex=${pollIndex}`)
          if (res.ok) {
            const data = await res.json()
            if (data?.events) {
              for (const event of data.events) {
                if (event.type === 'status' || event.type === 'progress') {
                  const stage = event.message || event.stage || null
                  setProgressStage(stage)
                  if (event.progress) setProgressPercent(event.progress)
                }
                if (event.type === 'search') {
                  setIsSearching(true)
                  setProgressStage(`Searching: ${event.query}`)
                }
                // ─── v16.3: Live reasoning stream ─────────────────────────
                if (event.type === 'thinking' && event.data) {
                  appendLiveThinking((event.data as { text: string }).text)
                }
                // ─── v16.3: Live answer stream ──────────────────────────
                // NOTE: use streamMsgId (a stable local), NOT liveAnswerMessageId
                // from the store — React state is captured at closure-creation
                // time here and would be stale (null) for the whole poll loop.
                if (event.type === 'answer' && event.data) {
                  const chunk = (event.data as { text: string }).text
                  if (chunk && convId) {
                    appendLiveAnswer(convId, streamMsgId, chunk)
                  }
                }
              }
              pollIndex += data.events.length
            }
            if (data?.completed) break
          }
        } catch {
          // Polling errors are non-fatal — the main chat request handles real errors
        }
        await new Promise(r => setTimeout(r, 500))
      }
    })()

    try {
      // Send at most the last 4 messages, and truncate each one to keep the
      // total payload small. The server also enforces a hard context budget,
      // but truncating here first means less data over the wire and avoids
      // hitting Vercel's 4.5MB serverless request body limit on long chats.
      const MAX_MSG_CHARS = 6000
      const history = messages.slice(-4).map((m) => {
        const c = m.content
        if (c.length <= MAX_MSG_CHARS) return { role: m.role, content: c }
        // Keep head + tail so context and final code are both preserved.
        const head = c.slice(0, Math.floor(MAX_MSG_CHARS * 0.55))
        const tail = c.slice(c.length - Math.floor(MAX_MSG_CHARS * 0.45))
        return {
          role: m.role,
          content: `${head}\n\n…[truncated ${c.length - MAX_MSG_CHARS} chars]…\n\n${tail}`,
        }
      })
      // v0.5: Extract files from the last assistant message to send as
      // project context for follow-up detection. This gives the specialist
      // the actual current code instead of relying on truncated history.
      const lastAssistantMsg = [...messages].reverse().find(
        (m) => m.role === 'assistant' && !m.content.startsWith('⚠️') && m.content.includes('```')
      )
      const projectFiles = lastAssistantMsg
        ? extractFiles(lastAssistantMsg.content).map((f) => ({ name: f.name, code: f.code, lang: f.lang }))
        : []

      const result = await sendChatGroq(text, activeAgent, history, {
        model: modelChoice,
        normalScale,
        tritosScale,
        forceOpenRouterSpecialist: retryOpts?.forceOpenRouterSpecialist,
        onQueueUpdate: (update) => setQueueUpdate(update),
        projectFiles,
        requestId,
      })

      if (result.needsModelSwitch) {
        // Remove the streaming placeholder before adding the error message
        if (convId && streamMsgId) truncateMessagesFrom(convId, streamMsgId)
        addMessage(convId!, {
          id: `msg-${Date.now()}`,
          role: 'assistant',
          content: result.message || `${result.modelTrack === 'tritos' ? 'Tritos' : 'Normal'} is currently rate-limited.`,
          agent: activeAgent || 'game_coder',
          timestamp: Date.now(),
          needsModelSwitch: true,
          modelTrack: result.modelTrack,
          canSwitchToOpenRouter: result.canSwitchToOpenRouter,
          originalUserText: text,
        })
        return
      }

      // v16.3: Remove the streaming placeholder and add the final message.
      // The placeholder was being filled by appendLiveAnswer, but we replace
      // it with the authoritative result from the server (which may have
      // been through validation/retry/fix passes).
      if (convId && streamMsgId) {
        truncateMessagesFrom(convId, streamMsgId)
      }
      addMessage(convId!, {
        id: `msg-${Date.now()}`,
        role: 'assistant',
        content: result.content,
        agent: result.agent,
        timestamp: Date.now(),
        tritosMode: !!result.tritosMode,
        searchUsed: !!result.searchUsed,
        searchEngine: result.searchEngine,
        // v16.3: Persist captured reasoning on the message so it can be
        // re-opened via the ThinkingBlock after generation completes.
        thinking: result.reasoning || undefined,
      })
      addTokens(result.tokensUsed || 0)
    } catch (err) {
      // Remove the streaming placeholder on error
      if (convId && streamMsgId) truncateMessagesFrom(convId, streamMsgId)
      let errMsg = err instanceof Error ? err.message : 'Unknown error'
      // Log the real error so it's visible in the browser console / Vercel logs.
      console.error('[TridentAI] Chat request failed:', err)
      // Sanitize: only hide messages that could leak raw request/response
      // internals (a literal API key, or a raw JSON error blob). Everything
      // else — including our own deliberately user-facing messages — passes
      // through untouched.
      if (errMsg.includes('gsk_') || /^\s*\{/.test(errMsg) || errMsg.includes('"error"')) {
        errMsg = 'Something went wrong talking to the AI provider. Please try again in a moment.'
      }
      addMessage(convId!, {
        id: `msg-${Date.now()}`,
        role: 'assistant',
        content: `⚠️ ${errMsg}`,
        agent: activeAgent || 'game_coder',
        timestamp: Date.now(),
      })
    } finally {
      progressPollingDone = true
      setIsGenerating(false)
      setQueueUpdate(null)
      setProgressStage(null)
      setProgressPercent(0)
      setIsSearching(false)
      // v16.3: Clear live streaming state
      setLiveThinking('')
      setLiveAnswerMessageId(null)
    }
  }

  // Resend the original user turn, forcing the OpenRouter backup model
  // instead of Groq — triggered by the "Switch backend?" button.
  const handleSwitchModel = (originalText: string) => {
    handleSubmit(originalText, { forceOpenRouterSpecialist: true })
  }

  // Regenerate: drop the given assistant message (and anything after it —
  // there normally isn't anything, since this only shows on the last
  // message), then resend the user turn that produced it.
  const handleRegenerate = (assistantMsgId: string) => {
    if (!activeConversationId || isGenerating) return
    const idx = messages.findIndex((m) => m.id === assistantMsgId)
    if (idx <= 0) return
    const precedingUserMsg = [...messages.slice(0, idx)].reverse().find((m) => m.role === 'user')
    if (!precedingUserMsg) return
    truncateMessagesFrom(activeConversationId, assistantMsgId)
    handleSubmit(precedingUserMsg.content, { isRegenerate: true })
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSubmit() }
  }

  const handleTextareaInput = () => {
    const ta = textareaRef.current
    if (ta) { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 200) + 'px' }
  }

  return (
    <div className="h-screen flex bg-background">
      {/* Thin icon sidebar (Claude-style) */}
      <aside className="hidden md:flex w-14 flex-col items-center py-4 gap-1 border-r border-border bg-[#F5F5F3] shrink-0">
        {/* New chat */}
        <button
          onClick={() => createConversation()}
          className="w-9 h-9 flex items-center justify-center rounded-lg hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
          title="New Chat"
        >
          <Plus className="w-[18px] h-[18px]" />
        </button>

        {/* Chat history — opens slide-out */}
        <button
          onClick={() => setSidebarOpen(true)}
          className="w-9 h-9 flex items-center justify-center rounded-lg hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
          title="Chat History"
        >
          <MessageSquare className="w-[18px] h-[18px]" />
        </button>

        {/* Preview All */}
        {allConversationFiles.length > 0 && (
          <button
            onClick={() => setPreviewAllOpen(true)}
            className="w-9 h-9 flex items-center justify-center rounded-lg hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
            title={`Preview All (${allConversationFiles.length})`}
          >
            <Play className="w-[18px] h-[18px]" />
          </button>
        )}

        {/* Agent selector */}
        <Select value={activeAgent || 'auto'} onValueChange={(v) => setActiveAgent(v === 'auto' ? null : v)}>
          <SelectTrigger className="w-9 h-9 p-0 border-0 bg-transparent hover:bg-accent rounded-lg [&_svg]:hidden">
            <div className="flex items-center justify-center w-full">
              <Cpu className="w-[18px] h-[18px] text-muted-foreground" />
            </div>
          </SelectTrigger>
          <SelectContent className="bg-popover border-border">
            <SelectItem value="auto">Team-Work</SelectItem>
            {GROQ_AGENTS.map((a) => (
              <SelectItem key={a.key} value={a.key}>{a.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>

        {/* Settings */}
        <ConnectionSettings compact />

        {/* Subscription / Pricing */}
        <button
          onClick={() => setPricingOpen(true)}
          className="w-9 h-9 flex items-center justify-center rounded-lg hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
          title="Subscription & Pricing"
        >
          <CreditCard className="w-[18px] h-[18px]" />
        </button>

        <div className="flex-1" />

        {/* User avatar / login (always at bottom) */}
        <UserMenu />
      </aside>

      {/* Mobile sidebar (slide-out) */}
      <Sheet open={sidebarOpen} onOpenChange={setSidebarOpen}>
        <SheetContent side="left" className="w-72 p-0 bg-card border-border">
          <SheetHeader className="p-4 pb-0">
            <SheetTitle className="flex items-center gap-2 text-sm">
              <Image src="/trident-logo.png" alt="Trident AI" width={32} height={32} quality={100} className="h-8 w-8 object-contain" />
            </SheetTitle>
          </SheetHeader>
          <SidebarContent onClose={() => setSidebarOpen(false)} />
        </SheetContent>
      </Sheet>

      {/* Main chat area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Minimal header */}
        <header className="h-12 flex items-center justify-between px-4 shrink-0 border-b border-border/50">
          <div className="flex items-center gap-2">
            <button
              onClick={() => setSidebarOpen(true)}
              className="md:hidden w-8 h-8 flex items-center justify-center rounded-lg hover:bg-accent transition-colors text-muted-foreground"
            >
              <Menu className="w-[18px] h-[18px]" />
            </button>
            <Image src="/trident-logo.png" alt="Trident AI" width={28} height={28} quality={100} className="h-7 w-7 object-contain" />
            {isGenerating && (
              <span className="text-xs text-muted-foreground ml-1">Generating…</span>
            )}
          </div>
          <PreviewAllDialog files={allConversationFiles} open={previewAllOpen} onOpenChange={setPreviewAllOpen} />
          <PricingDialog open={pricingOpen} onOpenChange={setPricingOpen} />
        </header>

        {messages.length === 0 ? (
          /* ─── Welcome / empty state (Claude-style centered) ─── */
          <div className="flex-1 flex flex-col items-center justify-center px-4 overflow-y-auto custom-scrollbar">
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4 }}
              className="flex flex-col items-center w-full max-w-[680px]"
            >
              {/* Trident logo + rotating welcome text */}
              <div className="flex items-center gap-3 mb-8">
                <Image src="/trident-logo.png" alt="TridentAI" width={40} height={40} quality={100} className="w-9 h-9 object-contain" />
                <h1 className="text-2xl font-medium text-foreground">{welcomeMessage}</h1>
              </div>

              {/* Input (centered, Claude-style pill) */}
              <form onSubmit={handleSubmit} className="w-full">
                <div className="relative w-full bg-card border border-border rounded-2xl shadow-sm focus-within:border-primary/40 focus-within:ring-2 focus-within:ring-primary/10 transition-all">
                  <Textarea
                    ref={textareaRef}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={handleKeyDown}
                    onInput={handleTextareaInput}
                    placeholder="How can I help you today?"
                    className="min-h-[56px] max-h-[200px] resize-none border-0 bg-transparent text-[15px] placeholder:text-muted-foreground/60 focus-visible:ring-0 focus-visible:ring-offset-0 rounded-2xl px-4 pt-3.5 pb-12"
                    rows={1}
                    disabled={isGenerating}
                  />
                  {/* Bottom bar inside input: model picker + send button */}
                  <div className="absolute bottom-0 left-0 right-0 flex items-center justify-between px-3 py-2.5">
                    <div className="flex items-center gap-1.5">
                      <ModelScalePicker compact />
                    </div>
                    <Button
                      type="submit"
                      size="icon"
                      disabled={!input.trim() || isGenerating}
                      className="h-8 w-8 shrink-0 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-30"
                    >
                      <Send className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                </div>
              </form>

              {/* Quick action buttons (Claude-style row) */}
              <div className="flex flex-wrap items-center justify-center gap-2 mt-4">
                {[
                  { text: 'Make a 2D game', icon: Code },
                  { text: 'Design a game menu', icon: Layers },
                  { text: 'Write a GLSL shader', icon: Shield },
                  { text: 'Build a HUD', icon: Search },
                ].map((suggestion, i) => {
                  const Icon = suggestion.icon
                  return (
                    <motion.button
                      key={i}
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ delay: 0.15 + i * 0.06 }}
                      onClick={() => setInput(suggestion.text)}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border bg-card hover:bg-accent transition-colors text-sm text-foreground/80 hover:text-foreground"
                    >
                      <Icon className="w-3.5 h-3.5 text-muted-foreground" />
                      <span>{suggestion.text}</span>
                    </motion.button>
                  )
                })}
              </div>
            </motion.div>
          </div>
        ) : (
          /* ─── Active conversation ─── */
          <>
            <div className="flex-1 overflow-y-auto custom-scrollbar">
              <div className="max-w-3xl mx-auto py-6 px-4 space-y-1 min-h-full flex flex-col justify-end">
                <AnimatePresence mode="popLayout">
                  {messages.map((msg, idx) => {
                    // v16.3: Hide the streaming placeholder while it's still
                    // empty — the TypingIndicator below (with its Thinking
                    // panel) is the working indicator. Once answer chunks start
                    // arriving, the bubble appears and fills in progressively.
                    if (msg.streaming && !msg.content.trim()) return null
                    const isLastAssistant = msg.role === 'assistant' && !msg.needsModelSwitch && idx === messages.length - 1 && !isGenerating
                    return (
                      <ChatMessage
                        key={msg.id}
                        message={msg}
                        onFollowUp={(p) => handleSubmit(p)}
                        onSwitchModel={handleSwitchModel}
                        onRegenerate={isLastAssistant ? () => handleRegenerate(msg.id) : undefined}
                      />
                    )
                  })}
                </AnimatePresence>
                {isGenerating && (
                  <TypingIndicator
                    agent={activeAgent || 'game_coder'}
                    useTritos={modelChoice === 'tritos'}
                    queueUpdate={queueUpdate}
                    progressStage={progressStage}
                    progressPercent={progressPercent}
                    isSearching={isSearching}
                    liveThinking={liveThinking}
                    onLeaveQueue={async () => {
                      if (queueUpdate?.ticketId) {
                        await leaveQueue(queueUpdate.ticketId)
                      }
                      setIsGenerating(false)
                      setQueueUpdate(null)
                    }}
                  />
                )}
                <div ref={messagesEndRef} />
              </div>
            </div>

            {/* Input area (active conversation) */}
            <div className="px-4 pb-4 pt-2">
              <form onSubmit={handleSubmit} className="max-w-3xl mx-auto">
                <div className="relative bg-card border border-border rounded-2xl shadow-sm focus-within:border-primary/40 focus-within:ring-2 focus-within:ring-primary/10 transition-all">
                  <Textarea
                    ref={textareaRef}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={handleKeyDown}
                    onInput={handleTextareaInput}
                    placeholder="How can I help you today?"
                    className="min-h-[56px] max-h-[200px] resize-none border-0 bg-transparent text-[15px] placeholder:text-muted-foreground/60 focus-visible:ring-0 focus-visible:ring-offset-0 rounded-2xl px-4 pt-3.5 pb-12"
                    rows={1}
                    disabled={isGenerating}
                  />
                  <div className="absolute bottom-0 left-0 right-0 flex items-center justify-between px-3 py-2.5">
                    <ModelScalePicker compact />
                    <Button
                      type="submit"
                      size="icon"
                      disabled={!input.trim() || isGenerating}
                      className="h-8 w-8 shrink-0 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-30"
                    >
                      <Send className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                </div>
              </form>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
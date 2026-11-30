import { useState, useEffect, useRef, createContext, useContext } from 'react'
import { WaterField } from './waterField'
import { LazyMotion, MotionConfig, domAnimation, m, useTransform, useInView, useMotionValue, useSpring } from 'framer-motion'

// Touch / small-screen detection — evaluated once instead of on every render.
const IS_COARSE =
  typeof window !== 'undefined' &&
  (window.matchMedia('(max-width: 768px)').matches || window.matchMedia('(pointer: coarse)').matches)

// ─── Theme Context ──────────────────────────────────────────────────────────
const ThemeContext = createContext({ theme: 'light', toggleTheme: () => {} })

function useTheme() {
  return useContext(ThemeContext)
}

function ThemeProvider({ children }) {
  const systemTheme = () =>
    window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'

  const [theme, setTheme] = useState(() => {
    if (localStorage.getItem('zaoyi-theme-manual') === '1') {
      const saved = localStorage.getItem('zaoyi-theme')
      if (saved === 'light' || saved === 'dark') return saved
    }
    return systemTheme()
  })

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    if (localStorage.getItem('zaoyi-theme-manual') === '1') {
      localStorage.setItem('zaoyi-theme', theme)
    }
  }, [theme])

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e) => {
      if (localStorage.getItem('zaoyi-theme-manual') === '1') return
      setTheme(e.matches ? 'dark' : 'light')
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const toggleTheme = () => {
    localStorage.setItem('zaoyi-theme-manual', '1')
    setTheme(prev => {
      const next = prev === 'light' ? 'dark' : 'light'
      localStorage.setItem('zaoyi-theme', next)
      return next
    })
  }

  return (
    <ThemeContext.Provider value={{ theme, toggleTheme }}>
      {children}
    </ThemeContext.Provider>
  )
}

// ─── Dot Grid + Water Surface Background ────────────────────────────────────
// A real height-field water simulation (see waterField.js) drives a dot grid
// rendered as a "holographic surface":
//   · dots shift with the surface slope (refraction) and shift hue with
//     height — crests go cyan, troughs go violet, still water stays lavender
//   · energetic regions (passing waves, the cursor lens) light up a wireframe
//     mesh between neighbouring dots
//   · bright crests get a soft bloom halo
//   · a click fires a thin shock ring + a HUD reticle with coordinates
// Desktop: cursor leaves a wake, click drops a stone.
// Mobile: grid hidden by default; a tap reveals what the water touches, then
// everything fades out and the loop stops.
function VBCodeBackground() {
  const canvasRef = useRef(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      canvas.style.display = 'none'
      return
    }

    const isCoarse = IS_COARSE
    const ctx = canvas.getContext('2d', { alpha: true })

    // ── Tuning ────────────────────────────────────────────────────────────
    const GAP = isCoarse ? 15 : 24 // dot spacing (px)
    const SUB = 2 // simulation cells per dot spacing (finer sim = rounder rings)
    const CELL = GAP / SUB
    const COURANT = 0.15
    const STEP_MS = 1000 / 120 // fixed physics step, independent of display Hz
    const MAX_STEPS = 4 // per frame, so a stalled tab doesn't spiral
    // Wave front speed in px/ms — the shock ring rides exactly on it
    const WAVE_SPEED = (Math.sqrt(COURANT) * CELL) / STEP_MS
    const DOT_RADIUS = isCoarse ? 1.5 : 1.45
    const DISPLACE = isCoarse ? 8 : 9 // px of shift per unit slope
    const MAX_SHIFT = GAP * 0.45
    const SLOPE_GLOW = isCoarse ? 1.8 : 1.4
    const LIGHT_GLOW = 0.9 // highlight on slopes facing the light
    const SHADOW = 0.5 // dimming on slopes facing away
    const HUE_GAIN = 3.2 // how quickly height pushes colour to cyan / violet
    const DROP_RADIUS = isCoarse ? 16 : 22
    const DROP_DEPTH = isCoarse ? 7 : 6
    const WAKE_DEPTH = 0.15
    const WAKE_SATURATION = 0.9
    const WAKE_SPACING = CELL * 1.5
    const HOVER_RADIUS = 170
    const HOVER_FOLLOW = 0.16
    const LIT_IN = 0.35
    const LIT_OUT = 0.1
    const MESH_MIN = 0.14 // energy needed before a mesh segment appears
    const HALO_MIN = 0.5 // glow needed before a crest blooms
    const SHOCK_LIFE = 1100
    const HUD_LIFE = 1000
    const QUIET = 0.015 // surface peak below which the water counts as still
    const HUES = 7 // violet … lavender (rest) … cyan
    const ALEVELS = 16
    const MLEVELS = 10
    const TWO_PI = Math.PI * 2

    const field = new WaterField({ cell: CELL, courant: COURANT, damping: isCoarse ? 0.985 : 0.992 })
    const dotBuckets = Array.from({ length: HUES * ALEVELS }, () => [])
    const meshBuckets = Array.from({ length: MLEVELS }, () => [])
    const halos = []
    const shocks = [] // { x, y, born }
    let dots = [] // { i, x, y, glow, lit }
    let dotCols = 0
    let PX = new Float32Array(0)
    let PY = new Float32Array(0)
    let EN = new Float32Array(0)
    let width = 0, height = 0
    let drawing = false
    let raf = null
    let lastFrame = 0
    let acc = 0
    let lastInput = performance.now()
    let lastTap = 0
    const mouse = { x: -9999, y: -9999, px: -9999, py: -9999, travel: 0, t: 0 }

    // ── Palette ───────────────────────────────────────────────────────────
    const mix = (a, b, t) => a.map((v, k) => Math.round(v + (b[k] - v) * t))
    let theme = null
    const getTheme = () => {
      const name = document.documentElement.getAttribute('data-theme') || 'light'
      if (theme && theme.name === name) return theme
      const isDark = name === 'dark'
      const violet = isDark ? [167, 139, 250] : [124, 92, 255]
      // Mid hue (between crest & trough) — a vivid indigo, not the muddy
      // lavender-grey, so energetic dots never read as grey.
      const rest = isDark ? [129, 140, 248] : [99, 102, 241]
      const cyan = isDark ? [34, 211, 238] : [6, 182, 212]
      const half = (HUES - 1) / 2
      const hues = Array.from({ length: HUES }, (_, h) =>
        h <= half ? mix(violet, rest, h / half) : mix(rest, cyan, (h - half) / half),
      )
      const peak = isCoarse ? (isDark ? 0.62 : 0.52) : (isDark ? 0.5 : 0.4)
      const styles = []
      for (let h = 0; h < HUES; h++) {
        for (let a = 0; a < ALEVELS; a++) {
          styles.push(`rgba(${hues[h].join(',')},${((peak * (a + 1)) / ALEVELS).toFixed(4)})`)
        }
      }
      // One soft bloom sprite per hue, drawn with drawImage (cheap)
      const sprites = hues.map((rgb) => {
        const s = document.createElement('canvas')
        s.width = s.height = 64
        const g = s.getContext('2d')
        const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32)
        grad.addColorStop(0, `rgba(${rgb.join(',')},0.9)`)
        grad.addColorStop(0.35, `rgba(${rgb.join(',')},0.28)`)
        grad.addColorStop(1, `rgba(${rgb.join(',')},0)`)
        g.fillStyle = grad
        g.fillRect(0, 0, 64, 64)
        return s
      })
      const mesh = ctx.createLinearGradient(0, 0, width, height)
      mesh.addColorStop(0, `rgb(${violet.join(',')})`)
      mesh.addColorStop(0.5, `rgb(${mix(violet, cyan, 0.5).join(',')})`)
      mesh.addColorStop(1, `rgb(${cyan.join(',')})`)
      theme = {
        name,
        isDark,
        base: isCoarse ? (isDark ? 0.2 : 0.14) : (isDark ? 0.1 : 0.07),
        peak,
        styles,
        sprites,
        mesh,
        meshAlpha: isDark ? 0.42 : 0.3,
        haloAlpha: isDark ? 0.55 : 0.26,
        accent: `rgb(${mix(violet, cyan, 0.35).join(',')})`,
        hud: isDark ? 'rgba(200,210,255,' : 'rgba(70,60,140,',
      }
      return theme
    }

    const buildDots = () => {
      const { cols, rows, ox, oy } = field
      dots = []
      dotCols = 0
      // Dots sit on every SUB-th cell inside the visible area (never on the
      // outermost row, so central differences always have neighbours).
      for (let r = 1; r < rows - 1; r += SUB) {
        const y = oy + r * CELL
        if (y < -GAP || y > height + GAP) continue
        let n = 0
        for (let c = 1; c < cols - 1; c += SUB) {
          const x = ox + c * CELL
          if (x < -GAP || x > width + GAP) continue
          dots.push({ i: r * cols + c, x, y, glow: 0, lit: 0 })
          n++
        }
        dotCols = n
      }
      PX = new Float32Array(dots.length)
      PY = new Float32Array(dots.length)
      EN = new Float32Array(dots.length)
    }

    const resize = () => {
      const w = window.innerWidth
      const h = window.innerHeight
      // Mobile browser chrome show/hide fires resize — ignore small changes.
      if (isCoarse && width > 0 && Math.abs(w - width) < 40 && Math.abs(h - height) < 120) return
      const dpr = Math.min(window.devicePixelRatio || 1, isCoarse ? 1.5 : 2)
      width = w
      height = h
      canvas.width = w * dpr
      canvas.height = h * dpr
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      field.resize(w, h)
      buildDots()
      theme = null // mesh gradient spans the viewport
      ctx.clearRect(0, 0, w, h)
    }

    const drawShocks = (now, th) => {
      for (let s = shocks.length - 1; s >= 0; s--) {
        const shock = shocks[s]
        // rAF timestamps can trail the event's performance.now() slightly
        const age = Math.max(0, now - shock.born)
        if (age > Math.max(SHOCK_LIFE, HUD_LIFE)) {
          shocks.splice(s, 1)
          continue
        }
        // Thin leading ring riding the wave front + a fainter echo behind it
        if (age < SHOCK_LIFE) {
          const t = age / SHOCK_LIFE
          const fade = (1 - t) * (1 - t)
          const r = age * WAVE_SPEED
          ctx.strokeStyle = th.mesh
          ctx.globalAlpha = fade * (th.isDark ? 0.75 : 0.55)
          ctx.lineWidth = 1.2
          ctx.beginPath()
          ctx.arc(shock.x, shock.y, r + 4, 0, TWO_PI)
          ctx.stroke()
          ctx.globalAlpha = fade * 0.25
          ctx.lineWidth = 0.8
          ctx.beginPath()
          ctx.arc(shock.x, shock.y, Math.max(0, r * 0.62), 0, TWO_PI)
          ctx.stroke()
        }
        // HUD reticle: four ticks that open up, plus a coordinate readout
        if (age < HUD_LIFE) {
          const t = age / HUD_LIFE
          const a = t < 0.15 ? t / 0.15 : 1 - (t - 0.15) / 0.85
          const open = 6 + 10 * (1 - (1 - t) ** 3)
          ctx.globalAlpha = a * 0.9
          ctx.strokeStyle = th.accent
          ctx.lineWidth = 1
          ctx.beginPath()
          for (let q = 0; q < 4; q++) {
            const ang = q * (Math.PI / 2) + Math.PI / 4
            const cx = Math.cos(ang), cy = Math.sin(ang)
            ctx.moveTo(shock.x + cx * open, shock.y + cy * open)
            ctx.lineTo(shock.x + cx * (open + 6), shock.y + cy * (open + 6))
          }
          ctx.stroke()
          ctx.fillStyle = th.accent
          ctx.fillRect(shock.x - 1, shock.y - 1, 2, 2)
          ctx.font = '500 10px "Source Code Pro", ui-monospace, monospace'
          ctx.fillStyle = `${th.hud}${(a * 0.75).toFixed(3)})`
          ctx.fillText(
            `${String(Math.round(shock.x)).padStart(4, '0')} · ${String(Math.round(shock.y)).padStart(4, '0')}`,
            shock.x + open + 10,
            shock.y - open - 4,
          )
        }
      }
      ctx.globalAlpha = 1
    }

    const draw = (now) => {
      const elapsed = Math.min(100, now - lastFrame)
      lastFrame = now
      const k = elapsed / 16.67

      // Fixed-step physics; render interpolates between the last two states.
      acc += elapsed
      let steps = 0
      while (acc >= STEP_MS && steps < MAX_STEPS) {
        field.step()
        acc -= STEP_MS
        steps++
      }
      if (steps === MAX_STEPS) acc = 0
      const alphaT = acc / STEP_MS
      const cur = field.cur
      const prev = field.prev
      const cols = field.cols
      const hv = (i) => prev[i] + (cur[i] - prev[i]) * alphaT

      const th = getTheme()
      const { base, peak } = th
      const levelScale = (ALEVELS - 1) / peak
      const half = (HUES - 1) / 2
      const hoverK = 1 - Math.pow(1 - HOVER_FOLLOW, k)
      const litInK = 1 - Math.pow(1 - LIT_IN, k)
      const litOutK = 1 - Math.pow(1 - LIT_OUT, k)
      const mx = mouse.x, my = mouse.y
      const hoverR2 = HOVER_RADIUS * HOVER_RADIUS
      let busy = shocks.length > 0

      ctx.clearRect(0, 0, width, height)

      // ── Pass 1: surface → per-dot position, energy, colour bucket ──────
      for (let d = 0; d < dots.length; d++) {
        const dot = dots[d]
        const i = dot.i
        const h0 = hv(i)
        const gx = hv(i + 1) - hv(i - 1)
        const gy = hv(i + cols) - hv(i - cols)
        const slope = Math.sqrt(gx * gx + gy * gy)
        // Light from the top-left: slopes facing it brighten, others dim.
        const light = -(gx + gy) * 0.7071

        let sx = -gx * DISPLACE
        let sy = -gy * DISPLACE
        if (sx > MAX_SHIFT) sx = MAX_SHIFT; else if (sx < -MAX_SHIFT) sx = -MAX_SHIFT
        if (sy > MAX_SHIFT) sy = MAX_SHIFT; else if (sy < -MAX_SHIFT) sy = -MAX_SHIFT

        let wave = slope * SLOPE_GLOW + (light > 0 ? light * LIGHT_GLOW : 0)
        if (wave > 1.4) wave = 1.4

        // Soft lens around the cursor (desktop), eased per dot
        if (!isCoarse) {
          let hoverTarget = 0
          const ddx = dot.x - mx, ddy = dot.y - my
          const d2 = ddx * ddx + ddy * ddy
          if (d2 < hoverR2) {
            const p = 1 - Math.sqrt(d2) / HOVER_RADIUS
            hoverTarget = p * p * (3 - 2 * p) * 0.7
          }
          const delta = hoverTarget - dot.glow
          dot.glow += delta * hoverK
          if (delta > 0.004 || delta < -0.004) busy = true
        }

        let reveal = 1
        if (isCoarse) {
          const target = wave > 0.07 ? Math.min(1, 0.3 + wave * 1.6) : 0
          dot.lit += (target - dot.lit) * (target > dot.lit ? litInK : litOutK)
          if (dot.lit > 0.01) busy = true
          reveal = dot.lit
        }

        const glow = Math.min(1, wave + dot.glow)
        const x = dot.x + sx
        const y = dot.y + sy
        PX[d] = x
        PY[d] = y
        EN[d] = glow * reveal

        let alpha = (base + (peak - base) * glow) * reveal
        if (light < 0) alpha *= 1 - Math.min(0.6, -light * SHADOW)
        if (alpha < 0.01) continue

        // Hue follows height: crest → cyan, trough → violet, flat → lavender
        let hn = h0 * HUE_GAIN
        if (hn > 1) hn = 1; else if (hn < -1) hn = -1
        const hue = Math.round(half + hn * half * Math.min(1, glow * 2))
        const level = Math.min(ALEVELS - 1, Math.round(alpha * levelScale))
        const radius = DOT_RADIUS + glow * (isCoarse ? 2.1 : 1.4)
        dotBuckets[hue * ALEVELS + level].push(x, y, radius)
        if (glow > HALO_MIN) halos.push(hue, x, y, glow * reveal)
      }

      // ── Pass 2: wireframe mesh between energetic neighbours ────────────
      const meshScale = (MLEVELS - 1) / (1 - MESH_MIN)
      for (let d = 0; d < dots.length; d++) {
        const e = EN[d]
        if (e < MESH_MIN) continue
        const col = d % dotCols
        if (col < dotCols - 1) {
          const e2 = Math.min(e, EN[d + 1])
          if (e2 >= MESH_MIN) meshBuckets[Math.round((e2 - MESH_MIN) * meshScale)].push(PX[d], PY[d], PX[d + 1], PY[d + 1])
        }
        const below = d + dotCols
        if (below < dots.length) {
          const e2 = Math.min(e, EN[below])
          if (e2 >= MESH_MIN) meshBuckets[Math.round((e2 - MESH_MIN) * meshScale)].push(PX[d], PY[d], PX[below], PY[below])
        }
      }
      ctx.strokeStyle = th.mesh
      ctx.lineWidth = 0.6
      for (let l = 0; l < MLEVELS; l++) {
        const b = meshBuckets[l]
        if (b.length === 0) continue
        ctx.globalAlpha = th.meshAlpha * ((l + 1) / MLEVELS) ** 1.4
        ctx.beginPath()
        for (let j = 0; j < b.length; j += 4) {
          ctx.moveTo(b[j], b[j + 1])
          ctx.lineTo(b[j + 2], b[j + 3])
        }
        ctx.stroke()
        b.length = 0
      }

      // ── Pass 3: bloom on bright crests ─────────────────────────────────
      if (halos.length) {
        if (th.isDark) ctx.globalCompositeOperation = 'lighter'
        for (let j = 0; j < halos.length; j += 4) {
          const g = halos[j + 3]
          const size = 8 + g * 16
          ctx.globalAlpha = th.haloAlpha * (g - HALO_MIN) / (1 - HALO_MIN)
          ctx.drawImage(th.sprites[halos[j]], halos[j + 1] - size / 2, halos[j + 2] - size / 2, size, size)
        }
        ctx.globalCompositeOperation = 'source-over'
        ctx.globalAlpha = 1
        halos.length = 0
      }

      // ── Pass 4: dots, one path + fill per (hue, alpha) bucket ──────────
      for (let s = 0; s < dotBuckets.length; s++) {
        const b = dotBuckets[s]
        if (b.length === 0) continue
        ctx.beginPath()
        for (let j = 0; j < b.length; j += 3) {
          ctx.moveTo(b[j] + b[j + 2], b[j + 1])
          ctx.arc(b[j], b[j + 1], b[j + 2], 0, TWO_PI)
        }
        ctx.fillStyle = th.styles[s]
        ctx.fill()
        b.length = 0
      }

      // ── Pass 5: shock rings + HUD ──────────────────────────────────────
      if (shocks.length) drawShocks(now, th)

      const still = field.peak < QUIET
      if (still && !busy && now - lastInput > 300) {
        // Water is flat: zero the residue so the next frame starts clean,
        // and idle until the next input.
        field.clear()
        if (isCoarse) ctx.clearRect(0, 0, width, height)
        drawing = false
        raf = null
        return
      }
      raf = requestAnimationFrame(draw)
    }

    const start = () => {
      lastInput = performance.now()
      if (drawing) return
      drawing = true
      lastFrame = performance.now()
      acc = 0
      raf = requestAnimationFrame(draw)
    }

    const drop = (x, y, strength = 1) => {
      field.press(x, y, DROP_RADIUS, DROP_DEPTH * strength, 1)
      shocks.push({ x, y, born: performance.now() })
      if (shocks.length > 6) shocks.shift()
      start()
    }

    // Cursor wake: stamp small velocity kicks along the travelled path.
    // Strength scales with speed and saturates where the water is already
    // deep, so moving at wave speed can't pile up a huge bow wave.
    const onMouseMove = (e) => {
      const x = e.clientX, y = e.clientY
      const now = performance.now()
      mouse.x = x
      mouse.y = y
      if (mouse.px < -9000) {
        mouse.px = x
        mouse.py = y
        mouse.t = now
        start()
        return
      }
      const dx = x - mouse.px, dy = y - mouse.py
      const dist = Math.hypot(dx, dy)
      const speed = dist / Math.max(8, now - mouse.t) // px/ms
      const speedF = Math.min(1, Math.max(0.5, speed / 0.8))
      let travelled = mouse.travel + dist
      let along = WAKE_SPACING - mouse.travel
      while (travelled >= WAKE_SPACING && dist > 0) {
        const t = Math.min(1, along / dist)
        const sx = mouse.px + dx * t, sy = mouse.py + dy * t
        const sat = Math.max(0, 1 - Math.abs(field.heightAt(sx, sy)) / WAKE_SATURATION)
        field.press(sx, sy, CELL * 1.8, WAKE_DEPTH * speedF * sat, 0)
        travelled -= WAKE_SPACING
        along += WAKE_SPACING
      }
      mouse.travel = travelled
      mouse.px = x
      mouse.py = y
      mouse.t = now
      start()
    }
    const onMouseLeave = () => {
      mouse.x = mouse.y = mouse.px = mouse.py = -9999
      mouse.travel = 0
      start()
    }
    const onMouseDown = (e) => drop(e.clientX, e.clientY, 1)

    // Mobile: splash on finger-down; click is a fallback, debounced.
    const onTouchStart = (e) => {
      if (e.touches.length !== 1) return
      const now = performance.now()
      if (now - lastTap < 80) return
      lastTap = now
      drop(e.touches[0].clientX, e.touches[0].clientY, 1)
    }
    const onClick = (e) => {
      const now = performance.now()
      if (now - lastTap < 420) return
      lastTap = now
      drop(e.clientX, e.clientY, 1)
    }

    const onResize = () => {
      resize()
      if (!isCoarse) start()
    }
    const onOrientation = () => setTimeout(onResize, 250)
    const themeObs = new MutationObserver(() => {
      theme = null
      if (!isCoarse) start()
    })

    resize()
    window.addEventListener('resize', onResize, { passive: true })
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    if (isCoarse) {
      window.addEventListener('orientationchange', onOrientation)
      window.addEventListener('touchstart', onTouchStart, { passive: true })
      window.addEventListener('click', onClick, { passive: true })
    } else {
      window.addEventListener('mousemove', onMouseMove, { passive: true })
      document.documentElement.addEventListener('mouseleave', onMouseLeave)
      window.addEventListener('mousedown', onMouseDown)
      start()
    }

    return () => {
      themeObs.disconnect()
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onOrientation)
      window.removeEventListener('touchstart', onTouchStart)
      window.removeEventListener('click', onClick)
      window.removeEventListener('mousemove', onMouseMove)
      document.documentElement.removeEventListener('mouseleave', onMouseLeave)
      window.removeEventListener('mousedown', onMouseDown)
      if (raf) cancelAnimationFrame(raf)
      drawing = false
    }
  }, [])

  return (
    <canvas
      ref={canvasRef}
      className="vb-canvas"
      aria-hidden="true"
      style={{
        position: 'fixed',
        inset: 0,
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
      }}
    />
  )
}

// ─── Scroll Reveal ───────────────────────────────────────────────────────────
function ScrollReveal({ children, direction = 'up', delay = 0, className = '' }) {
  const ref = useRef(null)
  const inView = useInView(ref, { once: true, margin: '-40px' })
  const isCoarse = IS_COARSE

  const variants = {
    hidden: isCoarse
      ? { opacity: 0, y: 12 }
      : {
          opacity: 0,
          y: direction === 'up' ? 40 : direction === 'down' ? -40 : 0,
          x: direction === 'left' ? 40 : direction === 'right' ? -40 : 0,
        },
    visible: {
      opacity: 1,
      y: 0,
      x: 0,
      transition: { duration: isCoarse ? 0.35 : 0.7, delay: isCoarse ? Math.min(delay, 0.08) : delay, ease: [0.25, 0.46, 0.45, 0.94] }
    }
  }

  return (
    <m.div
      ref={ref}
      initial="hidden"
      animate={inView ? 'visible' : 'hidden'}
      variants={variants}
      className={className}
    >
      {children}
    </m.div>
  )
}

// ─── AI E2E Coding Window ──────────────────────────────────────────────────
const PIPELINE_STEPS = [
  { label: '意图对齐', color: '#7c5cff' },
  { label: '规格定义', color: '#a855f7' },
  { label: '并行构建', color: '#06b6d4' },
  { label: '自动验证', color: '#10b981' },
  { label: '发布观测', color: '#f59e0b' },
]

const STEP_TIMINGS = [760, 820, 700, 640, 820]

// Agentic delivery loop: humans own intent & judgement, a fleet of agents owns
// execution & verification, and production signals flow back into the spec.
const PIPELINE_LOGS = [
  { step: 0, text: '编排智能体启动 — 加载代码库、AGENTS.md 与团队约定，建立项目记忆', meta: 'context.load', type: 'system' },
  { step: 0, text: '与业务方对话澄清意图 — 提炼 3 个业务目标、5 条约束与明确的非目标', meta: 'intent.sync', type: 'info' },
  { step: 0, text: '人工关卡 ✓ 产品负责人确认目标、边界与成功指标', meta: 'human.gate', type: 'success' },
  { step: 1, text: '规格智能体起草可执行规格 — 用户故事 → 验收标准 → 接口契约', meta: 'spec.md', type: 'system' },
  { step: 1, text: '验收标准编译为测试与评测集 — 38 条 Given/When/Then + 6 组 eval', meta: 'tests-first', type: 'info' },
  { step: 1, text: '架构决策记录 ADR-007 — 数据模型、权限边界与回滚策略', meta: 'adr.write', type: 'info' },
  { step: 1, text: '规格锁定 — 成为唯一事实来源，后续代码全部由此派生', meta: 'spec.lock', type: 'success' },
  { step: 2, text: '任务图拆解为 9 个子任务 — 分派给 6 个智能体，在隔离沙箱中并行执行', meta: 'fan-out×6', type: 'system' },
  { step: 2, text: '前端 · 服务端 · 数据迁移 · 基础设施同时推进，经 MCP 调用设计稿与内部 API', meta: 'mcp.tools', type: 'info' },
  { step: 2, text: '智能体自测循环 — 编写 → 运行 → 修复，测试由红转绿 38/38', meta: 'tdd.loop', type: 'info' },
  { step: 2, text: '9 个 PR 就绪 — 每个变更附意图说明、风险摘要与对应规格条目', meta: 'pr×9', type: 'success' },
  { step: 3, text: '审查智能体交叉评审 — 正确性、安全、性能三路独立审查', meta: 'review×3', type: 'system' },
  { step: 3, text: '发现 1 处越权访问边界 — 自动生成修复并补充回归用例', meta: 'fix.authz', type: 'info' },
  { step: 3, text: 'E2E · 视觉回归 · 评测集全部通过 — 覆盖率 94%，eval 得分 0.97', meta: 'evals.pass', type: 'success' },
  { step: 3, text: '人工关卡 ✓ 工程师审阅意图与风险，而不是逐行读代码', meta: 'human.gate', type: 'success' },
  { step: 4, text: '渐进式发布 — 特性开关 5% → 25% → 100%，异常指标自动回滚', meta: 'canary', type: 'system' },
  { step: 4, text: '生产环境上线 — SLO 正常，供应链签名与 SBOM 已归档', meta: 'prod.live', type: 'success' },
  { step: 4, text: '线上信号回流 — 用户行为与错误自动转为下一轮规格变更提案', meta: 'loop→spec', type: 'info' },
]

function AICodingWindow() {
  const [activeStep, setActiveStep] = useState(0)
  const [visibleLines, setVisibleLines] = useState([])
  const [done, setDone] = useState(false)
  const timerRef = useRef(null)
  const logContainerRef = useRef(null)
  const runIdRef = useRef(0)
  const rootRef = useRef(null)

  useEffect(() => {
    const el = logContainerRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [visibleLines])

  useEffect(() => {
    let cancelled = false
    let index = 0
    const runId = ++runIdRef.current
    // Mobile: slower cadence — progress still moves, fewer React updates while scrolling
    const mobileScale = IS_COARSE ? 1.35 : 1

    // Pause the log loop while the window is off-screen or the tab is hidden —
    // no point re-rendering something nobody can see.
    let offscreen = false
    let pending = null
    const isPaused = () => offscreen || document.hidden
    const schedule = (fn, delay) => {
      timerRef.current = setTimeout(() => {
        if (isPaused()) pending = fn
        else fn()
      }, delay)
    }
    const maybeResume = () => {
      if (!pending || isPaused()) return
      const fn = pending
      pending = null
      fn()
    }
    const io = new IntersectionObserver(([entry]) => {
      offscreen = !entry.isIntersecting
      maybeResume()
    })
    if (rootRef.current) io.observe(rootRef.current)
    document.addEventListener('visibilitychange', maybeResume)

    const resetAndLoop = () => {
      if (cancelled || runId !== runIdRef.current) return
      setDone(true)
      schedule(() => {
        if (cancelled || runId !== runIdRef.current) return
        setDone(false)
        setVisibleLines([])
        setActiveStep(0)
        index = 0
        schedule(addNextLine, 600)
      }, 2200)
    }

    const addNextLine = () => {
      if (cancelled || runId !== runIdRef.current) return
      if (index >= PIPELINE_LOGS.length) {
        resetAndLoop()
        return
      }
      const log = PIPELINE_LOGS[index]
      if (index === 0 || PIPELINE_LOGS[index - 1].step !== log.step) {
        setActiveStep(log.step)
      }
      setVisibleLines((prev) => [
        ...prev,
        {
          ...log,
          id: index,
          prefix: log.type === 'success' ? '✓' : log.type === 'system' ? '◆' : '›',
        },
      ])
      index += 1
      const delay = Math.round((STEP_TIMINGS[log.step] ?? 700) * mobileScale)
      schedule(addNextLine, delay)
    }

    schedule(addNextLine, 400)
    return () => {
      cancelled = true
      io.disconnect()
      document.removeEventListener('visibilitychange', maybeResume)
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const progress = Math.round(((activeStep + (done ? 1 : 0.35)) / PIPELINE_STEPS.length) * 100)
  const clampedProgress = Math.min(100, Math.max(8, progress))

  return (
    <m.div
      ref={rootRef}
      className="ai-pipeline"
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.55, ease: [0.25, 0.46, 0.45, 0.94] }}
    >
      {/* Mobile first screen: hero copy + empty stage + pipeline chrome through timeline */}
      <div className="ai-pipeline-fold">
        <div className="ai-pipeline-hero">
          <h1 className="ai-pipeline-hero-title">
            Ideas
            <span className="hero-arrow" aria-hidden="true">
              <svg viewBox="0 0 72 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                <defs>
                  <linearGradient id="heroArrowGrad" x1="0" y1="12" x2="72" y2="12" gradientUnits="userSpaceOnUse">
                    <stop stopColor="#7c5cff" stopOpacity="0.25" />
                    <stop offset="0.5" stopColor="#a855f7" />
                    <stop offset="1" stopColor="#06b6d4" />
                  </linearGradient>
                </defs>
                <circle cx="3.5" cy="12" r="1.4" fill="url(#heroArrowGrad)" opacity="0.28" />
                <circle cx="10" cy="12" r="1.7" fill="url(#heroArrowGrad)" opacity="0.4" />
                <circle cx="17" cy="12" r="2" fill="url(#heroArrowGrad)" opacity="0.52" />
                <circle cx="24.5" cy="12" r="2.3" fill="url(#heroArrowGrad)" opacity="0.66" />
                <circle cx="32.5" cy="12" r="2.7" fill="url(#heroArrowGrad)" opacity="0.82" />
                <path
                  d="M40 5.5 52 12 40 18.5"
                  stroke="url(#heroArrowGrad)"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d="M50 5.5 62 12 50 18.5"
                  stroke="url(#heroArrowGrad)"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            Software
            <br />
            <span className="hero-em">Faster</span>
          </h1>
          <p className="ai-pipeline-hero-tagline">
            <span className="nowrap-phrase">你定义意图，智能体集群负责交付</span>
            <span className="nowrap-phrase">——规格驱动、自动验证、持续进化。</span>
          </p>
          <div className="ai-pipeline-hero-stats">
            <span><CountUp value={10} suffix="×" /> 更快交付</span>
            <span className="hero-mini-stats-sep">/</span>
            <span><CountUp value={92} suffix="%" /> 更少缺陷</span>
            <span className="hero-mini-stats-sep">/</span>
            <span><CountUp value={60} suffix="%" /> 更低成本</span>
          </div>
          <p className="ai-pipeline-hero-stats-note">基于内部交付项目的综合估算</p>
        </div>

        <div className="ai-pipeline-stage-slot" aria-hidden="true" />

        <div className="ai-pipeline-card">
          <div className="ai-pipeline-header">
            <div className="ai-pipeline-header-left">
              <span className="ai-pipeline-dots" aria-hidden="true"><i /><i /><i /></span>
              <div className="ai-pipeline-heading">
                <span className="ai-pipeline-title">Agentic Delivery Loop</span>
                <span className="ai-pipeline-sub">zzyet.com · spec → agents → verify → ship</span>
              </div>
            </div>
            <div className="ai-pipeline-header-right">
              <span className={`ai-pipeline-live${done ? ' done' : ''}`}>
                <i />{done ? 'SHIPPED' : 'RUNNING'}
              </span>
              <span className="ai-pipeline-pct">{clampedProgress}%</span>
            </div>
          </div>

          <div className="ai-pipeline-bar" aria-hidden="true">
            <div className="ai-pipeline-bar-fill" style={{ width: `${clampedProgress}%` }} />
          </div>

          <ol className="ai-pipeline-timeline" aria-label="交付阶段">
            {PIPELINE_STEPS.map((step, i) => (
              <li
                key={step.label}
                className={`ai-pipeline-node${i < activeStep || done ? ' done' : ''}${i === activeStep && !done ? ' active' : ''}`}
                style={{ '--step-color': step.color }}
              >
                <span className="ai-pipeline-node-index">{String(i + 1).padStart(2, '0')}</span>
                <span className="ai-pipeline-node-label">{step.label}</span>
                {i < PIPELINE_STEPS.length - 1 && <span className="ai-pipeline-node-link" />}
              </li>
            ))}
          </ol>
        </div>
      </div>

      {/* Below the fold on mobile — log + footer */}
      <div className="ai-pipeline-continued">
        <div className="ai-pipeline-log vb-log-scroll" id="pipeline-log" ref={logContainerRef}>
          {visibleLines.map((log, i) => (
            <m.div
              key={`${log.step}-${i}-${log.text}`}
              className={`ai-pipeline-line type-${log.type}`}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.2 }}
            >
              <span className="ai-pipeline-line-prefix">
                {log.type === 'success' ? '✓' : log.type === 'system' ? '›' : '·'}
              </span>
              <span className="ai-pipeline-line-text">{log.text}</span>
              <span className="ai-pipeline-line-meta">{log.meta}</span>
            </m.div>
          ))}
          {!done && <span className="ai-pipeline-cursor" />}
        </div>

        <div className="ai-pipeline-footer">
          <span>{done ? '交付完成 · 信号回流下一轮' : `当前阶段 · ${PIPELINE_STEPS[activeStep].label}`}</span>
          <span>{visibleLines.length} events</span>
          <span>6 agents · 2 human gates</span>
        </div>
      </div>
    </m.div>
  )
}

// ─── Theme Toggle Button ────────────────────────────────────────────────────
function ThemeToggle() {
  const { theme, toggleTheme } = useTheme()

  return (
    <button
      className="theme-toggle"
      onClick={toggleTheme}
      aria-label={theme === 'light' ? '切换暗色模式' : '切换亮色模式'}
    >
      {theme === 'light' ? (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>
        </svg>
      ) : (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="5"/>
          <line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/>
          <line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/>
          <line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/>
          <line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>
        </svg>
      )}
    </button>
  )
}

// ─── Navbar ──────────────────────────────────────────────────────────────────
function Navbar() {
  const [scrolled, setScrolled] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 20)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  return (
    <nav className={`nav ${scrolled ? 'scrolled' : ''}`}>
      <div className="container nav-inner">
        <a href="/" className="nav-logo" style={{ textDecoration: 'none' }}>
          造翼科技
        </a>
        <ul className={`nav-links ${menuOpen ? 'open' : ''}`}>
          <li><a href="#pipeline" onClick={() => setMenuOpen(false)}>交付闭环</a></li>
          <li><a href="#advantages" onClick={() => setMenuOpen(false)}>AI 优势</a></li>
          <li><a href="#value" onClick={() => setMenuOpen(false)}>新范式</a></li>
          <li><a href="#compare" onClick={() => setMenuOpen(false)}>对比</a></li>
          <li><a href="#cta" onClick={() => setMenuOpen(false)}>联系</a></li>
        </ul>
        <div className="nav-actions">
          <a
            href="https://t.me/Morty_an"
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-primary nav-cta"
            onClick={() => setMenuOpen(false)}
          >
            预约咨询
          </a>
          <ThemeToggle />
          <button
            className="mobile-menu-btn"
            onClick={() => setMenuOpen(!menuOpen)}
            aria-label={menuOpen ? '关闭菜单' : '打开菜单'}
            aria-expanded={menuOpen}
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              {menuOpen
                ? <><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></>
                : <><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></>
              }
            </svg>
          </button>
        </div>
      </div>
    </nav>
  )
}

// ─── Count-up number (animates 0 → value once it scrolls into view) ────────
function CountUp({ value, suffix = '', duration = 1.4 }) {
  const ref = useRef(null)
  const inView = useInView(ref, { once: true, margin: '-40px' })
  const [display, setDisplay] = useState(0)

  useEffect(() => {
    if (!inView) return
    let raf
    let start = null
    const step = (ts) => {
      if (start === null) start = ts
      const progress = Math.min((ts - start) / (duration * 1000), 1)
      const eased = 1 - Math.pow(1 - progress, 3)
      setDisplay(Math.round(value * eased))
      if (progress < 1) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [inView, value, duration])

  return <span ref={ref}>{display}{suffix}</span>
}

// ─── Hero ────────────────────────────────────────────────────────────────────
function Hero() {
  // Mouse-reactive parallax for the background glow (desktop only)
  const mouseX = useMotionValue(0)
  const mouseY = useMotionValue(0)
  const smoothX = useSpring(mouseX, { stiffness: 40, damping: 20 })
  const smoothY = useSpring(mouseY, { stiffness: 40, damping: 20 })
  const orb1X = useTransform(smoothX, v => v * -30)
  const orb1Y = useTransform(smoothY, v => v * -20)

  useEffect(() => {
    const isCoarse =
      window.matchMedia('(max-width: 768px)').matches ||
      window.matchMedia('(pointer: coarse)').matches
    if (isCoarse) return
    const onMove = (e) => {
      mouseX.set(e.clientX / window.innerWidth - 0.5)
      mouseY.set(e.clientY / window.innerHeight - 0.5)
    }
    window.addEventListener('mousemove', onMove, { passive: true })
    return () => window.removeEventListener('mousemove', onMove)
  }, [mouseX, mouseY])

  return (
    <section className="hero hero-minimal">
      <div className="hero-scrim" />
      <m.div className="hero-glow" style={{ x: orb1X, y: orb1Y }} />
      <div className="hero-aurora" aria-hidden="true">
        <span className="hero-aurora-blob b1" />
        <span className="hero-aurora-blob b2" />
        <span className="hero-aurora-blob b3" />
      </div>

      <div className="hero-stage">
        <div className="container hero-layout hero-layout-stack">
          <AICodingWindow />
        </div>
      </div>

      <a href="#pipeline" className="hero-scroll-cue" aria-label="向下查看智能体交付闭环">
        <span>交付闭环</span>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M3 6L8 11L13 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>
      </a>
    </section>
  )
}

// ─── Pipeline ────────────────────────────────────────────────────────────────
const pipelineSteps = [
  { step: '01', title: '意图对齐', desc: '与业务方对话澄清目标、约束与非目标，智能体同步加载代码库与领域上下文', ai: '上下文工程 + 项目记忆 + 人工确认', color: '#7c5cff', accent: 'rgba(124,92,255,0.10)', icon: '🎯' },
  { step: '02', title: '规格定义', desc: '需求写成可执行规格：验收标准即测试、接口即契约，规格成为唯一事实来源', ai: 'Spec-Driven + 测试先行 + ADR', color: '#a855f7', accent: 'rgba(168,85,247,0.10)', icon: '📐' },
  { step: '03', title: '并行构建', desc: '任务图拆解后分派给多个智能体，在隔离沙箱中并行编码、自测、提交 PR', ai: '多智能体编排 + 沙箱 + MCP 工具', color: '#06b6d4', accent: 'rgba(6,182,212,0.10)', icon: '⚡' },
  { step: '04', title: '自动验证', desc: '审查智能体交叉评审，测试、评测集与安全扫描作为合并门禁，人只审意图与风险', ai: 'Agent Review + Evals + 安全门禁', color: '#10b981', accent: 'rgba(16,185,129,0.10)', icon: '🛡️' },
  { step: '05', title: '发布观测', desc: '特性开关渐进发布、异常自动回滚，线上信号回流驱动下一轮规格迭代', ai: '渐进发布 + 可观测性 + 反馈回流', color: '#f59e0b', accent: 'rgba(245,158,11,0.10)', icon: '🔁' },
]

function Pipeline() {
  return (
    <section id="pipeline" className="section">
      <div className="section-glow" aria-hidden="true" />
      <div className="container">
        <ScrollReveal>
          <span className="badge">智能体交付闭环</span>
          <h2 className="section-title" style={{ marginTop: 16 }}>
            规格驱动的<span className="gradient-text">端到端</span>交付闭环
          </h2>
          <p className="section-subtitle">
            不是在旧流程的每一步加一个 AI 助手，而是重建流程本身：人负责意图与判断，智能体集群负责实现与验证，线上信号自动回流成为下一轮规格。
          </p>
        </ScrollReveal>

        {/* Horizontal pipeline cards */}
        <div className="pipeline-grid" style={{ marginTop: 60 }}>
          {pipelineSteps.map((item, i) => (
            <ScrollReveal key={item.step} delay={i * 0.12} className="pipeline-cell">
              <m.div
                className="pipeline-card"
                whileHover={{ y: -6, boxShadow: `0 12px 40px -12px ${item.color}40` }}
                transition={{ duration: 0.3 }}
                style={{
                  '--pc-accent': item.color,
                  '--pc-accent-bg': item.accent,
                  borderTop: `3px solid ${item.color}`,
                }}
              >
                <div className="pipeline-step-header">
                  <div
                    className="pipeline-step-badge"
                    style={{ background: item.accent, color: item.color }}
                    aria-hidden="true"
                  >
                    {item.icon}
                  </div>
                  <h3 className="pipeline-step-title">
                    <span className="pipeline-step-num">{item.step}</span>
                    {item.title}
                  </h3>
                </div>

                {/* Connector arrow (between cards) */}
                {i < pipelineSteps.length - 1 && (
                  <div className="pipeline-arrow">
                    <svg width="28" height="28" viewBox="0 0 28 28" fill="none">
                      <circle cx="14" cy="14" r="13" stroke={item.color} strokeWidth="1.5" strokeDasharray="3 3" opacity="0.4"/>
                      <path d="M12 10L16 14L12 18" stroke={item.color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" opacity="0.7"/>
                    </svg>
                  </div>
                )}

                <p style={{ color: 'var(--text-body)', fontSize: 14, lineHeight: 1.7, marginBottom: 16, flex: 1 }}>
                  {item.desc}
                </p>

                {/* AI capability tag */}
                <span style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 12,
                  fontWeight: 500,
                  color: item.color,
                  background: item.accent,
                  padding: '5px 12px',
                  borderRadius: 6,
                  border: `1px solid ${item.color}20`,
                  alignSelf: 'flex-start',
                }}>
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke={item.color} strokeWidth="1.5">
                    <path d="M8 1.5C8 1.5 3 4.5 3 8.5V13.5L8 15L13 13.5V8.5C13 4.5 8 1.5 8 1.5Z"/>
                  </svg>
                  {item.ai}
                </span>
              </m.div>
            </ScrollReveal>
          ))}
        </div>

        <ScrollReveal delay={0.2}>
          <div className="pipeline-loop-note">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/>
              <path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/>
            </svg>
            <span>05 → 01 持续循环：每次上线都让规格、测试与项目记忆更完整，下一轮交付更快、更准。</span>
          </div>
        </ScrollReveal>
      </div>
    </section>
  )
}

// ─── Advantage Cards ─────────────────────────────────────────────────────────
const advantages = [
  { number: '10×', label: '交付速度提升', desc: '多个智能体并行、异步工作，人只在关键关卡决策，交付周期从“月”缩短到“天”', color: 'var(--accent)' },
  { number: '92%', label: '缺陷合并前拦截', desc: '测试先行 + 多路审查智能体 + 评测门禁，缺陷在进入主干之前就被发现并修复', color: 'var(--teal)' },
  { number: '60%', label: '开发成本降低', desc: '精干的工程团队驾驭智能体集群，人力集中在架构、产品判断与质量把关', color: 'var(--violet)' },
]

function AdvantageCards() {
  return (
    <section id="advantages" className="section">
      <div className="section-glow" aria-hidden="true" />
      <div className="container">
        <ScrollReveal>
          <span className="badge">AI 优势</span>
          <h2 className="section-title" style={{ marginTop: 16 }}>
            用<span className="gradient-text">数据</span>说话
          </h2>
        </ScrollReveal>

        <div style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
          gap: 24,
          marginTop: 48
        }}>
          {advantages.map((item, i) => (
            <ScrollReveal key={item.label} delay={i * 0.15}>
              <m.div
                className="card"
                whileHover={{ y: -6, boxShadow: 'var(--shadow-glow)' }}
                transition={{ duration: 0.3 }}
                style={{ textAlign: 'center' }}
              >
                <div className="stat-number" style={{ color: item.color, WebkitTextFillColor: item.color }}>
                  {item.number}
                </div>
                <h3 style={{ fontSize: 18, fontWeight: 700, marginTop: 12, marginBottom: 8 }}>
                  {item.label}
                </h3>
                <p style={{ color: 'var(--text-body)', fontSize: 14, lineHeight: 1.7 }}>
                  {item.desc}
                </p>
              </m.div>
            </ScrollReveal>
          ))}
        </div>
      </div>
    </section>
  )
}

// ─── Value Propositions ──────────────────────────────────────────────────────
const values = [
  {
    icon: (
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
        <polyline points="14 2 14 8 20 8"/>
        <line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>
      </svg>
    ),
    title: '规格即源代码',
    desc: '规格、验收标准与架构决策是唯一事实来源。需求变化先改规格，代码随之再生成——每一行代码都能追溯到业务意图。',
    color: '#7c5cff',
    gradient: 'linear-gradient(135deg, #7c5cff, #a78bfa)',
  },
  {
    icon: (
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="5" r="2.5"/>
        <circle cx="5" cy="19" r="2.5"/><circle cx="12" cy="19" r="2.5"/><circle cx="19" cy="19" r="2.5"/>
        <path d="M12 7.5v9M12 10l-6 6.6M12 10l6 6.6"/>
      </svg>
    ),
    title: '人定方向，智能体执行',
    desc: '工程师从“写代码的人”升级为“智能体的编排者”：定义目标、设置关卡、做关键判断，把执行交给并行工作的智能体集群。',
    color: '#a855f7',
    gradient: 'linear-gradient(135deg, #a855f7, #c084fc)',
  },
  {
    icon: (
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 22s-8-4.5-8-11.8V3l8-1.5L20 3v7.2C20 17.5 12 22 12 22z"/>
        <path d="M9 12l2 2 4-4"/>
      </svg>
    ),
    title: '验证优先于生成',
    desc: '生成代码已不稀缺，可信才稀缺。测试、评测集、审查智能体与安全扫描组成自动门禁——拿不出证据的变更不会合并。',
    color: '#06b6d4',
    gradient: 'linear-gradient(135deg, #06b6d4, #22d3ee)',
  },
  {
    icon: (
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <polygon points="12 2 2 7 12 12 22 7 12 2"/>
        <polyline points="2 17 12 22 22 17"/>
        <polyline points="2 12 12 17 22 12"/>
      </svg>
    ),
    title: '上下文复利',
    desc: '代码库知识、团队约定与历史决策沉淀为智能体可读的项目记忆，每一次交付都让下一次更快、更准。',
    color: '#f59e0b',
    gradient: 'linear-gradient(135deg, #f59e0b, #fbbf24)',
  },
]

function ValueProps() {
  return (
    <section id="value" className="section">
      <div className="section-glow" aria-hidden="true" />
      <div className="container">
        <ScrollReveal>
          <span className="badge">新范式</span>
          <h2 className="section-title" style={{ marginTop: 16 }}>
            为什么是<span className="gradient-text">智能体原生</span>开发？
          </h2>
          <p className="section-subtitle">
            AI 不再只是写代码的助手。在新范式里，规格、上下文与验证才是核心资产，代码是可以随时再生成的产物。
          </p>
        </ScrollReveal>

        <div className="value-grid" style={{ marginTop: 56 }}>
          {values.map((item, i) => (
            <ScrollReveal key={item.title} delay={i * 0.12}>
              <m.div
                className="value-card"
                whileHover={{ y: -6 }}
                transition={{ duration: 0.3 }}
                style={{ '--vc-color': item.color }}
              >
                <div className="value-card-header">
                  <div className="value-icon" style={{ background: item.gradient }}>
                    {item.icon}
                  </div>
                  <h3 className="value-card-title">{item.title}</h3>
                </div>

                <p style={{ color: 'var(--text-body)', fontSize: 15, lineHeight: 1.8 }}>
                  {item.desc}
                </p>

                {/* Subtle bottom accent stripe */}
                <div style={{
                  position: 'absolute',
                  bottom: 0, left: 0, right: 0,
                  height: 3,
                  background: item.gradient,
                  borderRadius: '0 0 var(--radius) var(--radius)',
                  opacity: 0,
                  transition: 'opacity 0.3s ease',
                }} className="value-card-accent" />
              </m.div>
            </ScrollReveal>
          ))}
        </div>
      </div>
    </section>
  )
}

// ─── Comparison Table ────────────────────────────────────────────────────────
const compareRows = [
  { label: '开发核心', traditional: '人写代码', assisted: '人写代码，AI 补全', ai: '人定义规格，智能体实现' },
  { label: '需求到上线周期', traditional: '2-6 个月', assisted: '1-3 个月', ai: '3-14 天' },
  { label: '事实来源', traditional: '分散的文档与口头沟通', assisted: '代码 + 滞后的文档', ai: '可执行规格（验收即测试）' },
  { label: '工作方式', traditional: '多角色串行交接', assisted: '单人单线程 + 聊天助手', ai: '多智能体并行、异步执行' },
  { label: '质量保障', traditional: '测试阶段人工发现', assisted: '人工逐行审查 AI 代码', ai: '测试先行 + 审查智能体 + 评测门禁' },
  { label: '人的角色', traditional: '执行者', assisted: '执行者 + 校对者', ai: '架构师、编排者、决策者' },
  { label: '知识沉淀', traditional: '依赖个人经验', assisted: '每次对话从零开始', ai: '项目记忆持续复利' },
  { label: '上线之后', traditional: '被动响应故障', assisted: '被动响应故障', ai: '观测信号自动回流为规格' },
]

function ComparisonTable() {
  return (
    <section id="compare" className="section">
      <div className="section-glow" aria-hidden="true" />
      <div className="container">
        <ScrollReveal>
          <span className="badge">三代对比</span>
          <h2 className="section-title" style={{ marginTop: 16 }}>
            从 AI 辅助到<span className="gradient-text">智能体原生</span>
          </h2>
          <p className="section-subtitle">
            给工程师配一个编码助手，只是把旧流程跑得快一点；智能体原生改变的是谁来做、怎么验证、知识如何积累。
          </p>
        </ScrollReveal>

        <ScrollReveal delay={0.15}>
          <div className="compare-scroll" style={{ marginTop: 48 }}>
            <table className="compare-table compare-table-3gen">
              <thead>
                <tr>
                  <th style={{ width: '18%' }}>对比维度</th>
                  <th style={{ width: '24%' }}>
                    <span style={{ color: 'var(--text-muted)' }}>传统开发</span>
                  </th>
                  <th style={{ width: '26%' }}>
                    <span style={{ color: 'var(--text-muted)' }}>AI 辅助开发</span>
                  </th>
                  <th style={{ width: '32%' }}>
                      <span style={{ background: 'var(--gradient)', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent', backgroundClip: 'text' }}>
                      造翼 · 智能体原生
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {compareRows.map((row, i) => (
                  <m.tr
                    key={row.label}
                    initial={{ opacity: 0, x: -20 }}
                    whileInView={{ opacity: 1, x: 0 }}
                    viewport={{ once: true }}
                    transition={{ delay: i * 0.06, duration: 0.4 }}
                    style={{ background: i % 2 === 0 ? 'transparent' : 'var(--bg-card-hover)' }}
                  >
                    <td>{row.label}</td>
                    <td style={{ color: 'var(--text-muted)' }}>
                      <span className="cross">✕</span> {row.traditional}
                    </td>
                    <td style={{ color: 'var(--text-body)' }}>
                      <span className="partial">～</span> {row.assisted}
                    </td>
                    <td style={{ fontWeight: 600 }}>
                      <span className="check" style={{ marginRight: 4 }}>✓</span> {row.ai}
                    </td>
                  </m.tr>
                ))}
              </tbody>
            </table>
          </div>
        </ScrollReveal>
      </div>
    </section>
  )
}

// ─── CTA ─────────────────────────────────────────────────────────────────────
function CTA() {
  return (
    <section id="cta" className="cta-section">
      <div className="container">
        <ScrollReveal className="cta-panel">
          <span className="badge">立即开始</span>
          <h2 className="cta-title" style={{ marginTop: 16 }}>
            Ready to Build with <span className="gradient-text">Agents</span>?
          </h2>
          <p className="cta-subtitle">
            <span className="nowrap-phrase">你带来想法与判断，</span>
            <span className="nowrap-phrase">我们带来智能体集群与工程体系。</span>
          </p>

          <m.div
            className="cta-actions"
            initial={{ opacity: 0, y: 20 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ delay: 0.2, duration: 0.5 }}
          >
            <a href="https://t.me/Morty_an" target="_blank" rel="noopener noreferrer" className="btn btn-primary" style={{ padding: '16px 40px', fontSize: 16 }}>
              Start Your Project
            </a>
          </m.div>
        </ScrollReveal>
      </div>
    </section>
  )
}

// ─── Footer ──────────────────────────────────────────────────────────────────
function Footer() {
  return (
    <footer className="footer">
      <div className="container">
        <div className="footer-panel">
          <p className="footer-copy">© {new Date().getFullYear()} 造翼科技 ZaoYi Tech. 智能体原生端到端软件开发.</p>
          <p className="footer-contact">
            联系：<a href="https://t.me/Morty_an" target="_blank" rel="noopener noreferrer">@Morty_an</a>
          </p>
        </div>
      </div>
    </footer>
  )
}

// ─── App ─────────────────────────────────────────────────────────────────────
export default function App() {
  return (
    <ThemeProvider>
      {/* LazyMotion + `m` ships only the DOM animation features we use,
          instead of the full framer-motion bundle. */}
      <LazyMotion features={domAnimation} strict>
        <MotionConfig reducedMotion="user">
          <VBCodeBackground />
          <div style={{ position: 'relative', zIndex: 1 }}>
            <Navbar />
            <main>
              <Hero />
              <Pipeline />
              <AdvantageCards />
              <ValueProps />
              <ComparisonTable />
              <CTA />
            </main>
            <Footer />
          </div>
        </MotionConfig>
      </LazyMotion>
    </ThemeProvider>
  )
}

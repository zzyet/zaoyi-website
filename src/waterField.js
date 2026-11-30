// ─── Water height-field simulation ──────────────────────────────────────────
// Discrete 2D wave equation on a regular grid (classic "water ripple" scheme):
//
//   next = (2·cur − prev + C·∇²cur) · damping
//
// Rings, interference, wakes and dispersion all fall out of the physics instead
// of being hand-drawn. Edges have a sponge layer so waves die out at the screen
// border instead of bouncing back.

export class WaterField {
  /**
   * @param {object} o
   * @param {number} o.cell      grid spacing in CSS px
   * @param {number} o.courant   (c·dt/dx)², must stay < 0.5 for stability
   * @param {number} o.damping   per-step energy retention (0..1)
   * @param {number} o.sponge    width of the absorbing border, in cells
   */
  constructor({ cell, courant = 0.15, damping = 0.992, sponge = 12 }) {
    this.cell = cell
    this.courant = courant
    this.damping = damping
    this.sponge = sponge
    this.cols = 0
    this.rows = 0
    this.ox = 0
    this.oy = 0
    this.cur = new Float32Array(0)
    this.prev = new Float32Array(0)
    this.damp = new Float32Array(0)
    this.peak = 0 // max |h| after the last step — used to idle the loop
  }

  resize(width, height) {
    const { cell, sponge } = this
    // Extend past the viewport by the sponge width so absorption happens
    // off-screen and the visible area never looks "fenced".
    this.cols = Math.ceil(width / cell) + 1 + sponge * 2
    this.rows = Math.ceil(height / cell) + 1 + sponge * 2
    this.ox = (width - (this.cols - 1) * cell) / 2
    this.oy = (height - (this.rows - 1) * cell) / 2
    const n = this.cols * this.rows
    this.cur = new Float32Array(n)
    this.prev = new Float32Array(n)
    this.damp = new Float32Array(n)
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const edge = Math.min(c, r, this.cols - 1 - c, this.rows - 1 - r)
        let d = this.damping
        if (edge < sponge) {
          const t = 1 - edge / sponge
          d *= 1 - 0.3 * t * t
        }
        this.damp[r * this.cols + c] = edge === 0 ? 0 : d
      }
    }
    this.peak = 0
  }

  clear() {
    this.cur.fill(0)
    this.prev.fill(0)
    this.peak = 0
  }

  /**
   * Press a smooth Gaussian dent into the surface.
   * @param {number} x, y   CSS px
   * @param {number} radius CSS px (≈ 1σ)
   * @param {number} depth  dent depth in height units
   * @param {number} still  0 → pure velocity kick (wake), 1 → static dent
   *                        that relaxes into an outgoing ring (drop)
   */
  press(x, y, radius, depth, still = 1) {
    const { cell, cols, rows, cur, prev } = this
    const sigma = radius / cell
    const reach = Math.ceil(sigma * 2.6)
    const cx = (x - this.ox) / cell
    const cy = (y - this.oy) / cell
    const c0 = Math.max(1, Math.floor(cx - reach))
    const c1 = Math.min(cols - 2, Math.ceil(cx + reach))
    const r0 = Math.max(1, Math.floor(cy - reach))
    const r1 = Math.min(rows - 2, Math.ceil(cy + reach))
    const inv2s2 = 1 / (2 * sigma * sigma)
    for (let r = r0; r <= r1; r++) {
      const dy = r - cy
      for (let c = c0; c <= c1; c++) {
        const dx = c - cx
        const v = depth * Math.exp(-(dx * dx + dy * dy) * inv2s2)
        const i = r * cols + c
        cur[i] -= v
        prev[i] -= v * still
      }
    }
    if (depth > this.peak) this.peak = depth
  }

  /** Nearest-cell sample of the surface height at a CSS px point. */
  heightAt(x, y) {
    const c = Math.round((x - this.ox) / this.cell)
    const r = Math.round((y - this.oy) / this.cell)
    if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) return 0
    return this.cur[r * this.cols + c]
  }

  step() {
    const { cols, rows, courant, damp } = this
    const cur = this.cur
    const next = this.prev // reuse the old buffer in place
    let peak = 0
    for (let r = 1; r < rows - 1; r++) {
      let i = r * cols + 1
      for (let c = 1; c < cols - 1; c++, i++) {
        const h = cur[i]
        const lap = cur[i - 1] + cur[i + 1] + cur[i - cols] + cur[i + cols] - 4 * h
        const v = (2 * h - next[i] + courant * lap) * damp[i]
        next[i] = v
        const a = v < 0 ? -v : v
        if (a > peak) peak = a
      }
    }
    this.prev = cur
    this.cur = next
    this.peak = peak
  }
}

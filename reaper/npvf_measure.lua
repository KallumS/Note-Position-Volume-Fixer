--[[ Measuring a library's test notes: where each one is heard and how loud.

     Plain Lua, no REAPER: the window hands it a function that reads samples,
     and the tests hand it a WAV. A port of src/engine.js's analyse() and
     learnProfile() for notes played one at a time, and kept in step with
     them: tests/lua_parity.js measures the same renders with both and
     compares (decision 0007).

     Times are seconds from the start of the rendered test; sample arrays
     are 1-based Lua tables.
]]

local M = {}

M.DEFAULTS = {
  alignTo = "attack",  -- "attack": where the attack is heard; "start": where any sound begins
  attackDb = 12,       -- the attack is this many dB below the note's first peak
  startDb = 30,        -- the start of the sound, this many dB below it
  maxDelayMs = 400,    -- the latest a note's sound can start
  minRiseDb = 6,       -- a note must rise this much to count as found
  method = "auto",     -- "auto": each note's harmonics, else the whole sound | "harmonics" | "whole"
  dynamics = "velocity", -- what the test's levels are: "velocity" or "cc1"
}

local floor, max, min, abs, log, sin, cos, pi = math.floor, math.max, math.min, math.abs, math.log, math.sin, math.cos, math.pi
local function round(x) return floor(x + 0.5) end
local function log10(x) return log(x, 10) end
local HOP = 0.0005

------------------------------------------------------------------------------
-- Statistics
------------------------------------------------------------------------------

local function minmax(a)
  local lo, hi = math.huge, -math.huge
  for i = 1, #a do if a[i] < lo then lo = a[i] end if a[i] > hi then hi = a[i] end end
  return lo, hi
end
M.minmax = minmax

local function sorted(a) local s = {} for i = 1, #a do s[i] = a[i] end table.sort(s) return s end
function M.median(a)
  if #a == 0 then return 0 / 0 end
  local s = sorted(a)
  local m = #s // 2
  if #s % 2 == 1 then return s[m + 1] end
  return (s[m] + s[m + 1]) / 2
end
local median = M.median
function M.stdev(a)
  if #a < 2 then return 0 end
  local m = 0
  for i = 1, #a do m = m + a[i] end
  m = m / #a
  local v = 0
  for i = 1, #a do v = v + (a[i] - m) ^ 2 end
  return math.sqrt(v / (#a - 1))
end

local function solve(Mx, v)
  local n = #v
  local A = {}
  for i = 1, n do A[i] = {} for j = 1, n do A[i][j] = Mx[i][j] end A[i][n + 1] = v[i] end
  for c = 1, n do
    local piv = c
    for r = c + 1, n do if abs(A[r][c]) > abs(A[piv][c]) then piv = r end end
    A[c], A[piv] = A[piv], A[c]
    local d = A[c][c]
    if abs(d) < 1e-12 then return nil end
    for r = 1, n do
      if r ~= c then
        local f = A[r][c] / d
        for k = c, n + 1 do A[r][k] = A[r][k] - f * A[c][k] end
      end
    end
  end
  local out = {}
  for i = 1, n do out[i] = A[i][n + 1] / A[i][i] end
  return out
end

--- Least squares that a few loud or quiet notes can't drag (Huber weights), as in engine.js.
function M.robustFit(X, y)
  local n, p = #y, #X[1]
  local w, beta, scale = {}, nil, 1
  for i = 1, n do w[i] = 1 end
  for _ = 1, 30 do
    local Mx, v = {}, {}
    for a = 1, p do Mx[a] = {} for b = 1, p do Mx[a][b] = 0 end v[a] = 0 end
    for i = 1, n do
      local xi, wi = X[i], w[i]
      for a = 1, p do
        v[a] = v[a] + wi * xi[a] * y[i]
        for b = 1, p do Mx[a][b] = Mx[a][b] + wi * xi[a] * xi[b] end
      end
    end
    for a = 2, p do Mx[a][a] = Mx[a][a] + 1e-6 end
    local nb = solve(Mx, v)
    if not nb then break end
    beta = nb
    local r, ar = {}, {}
    for i = 1, n do
      local f = 0
      for a = 1, p do f = f + X[i][a] * beta[a] end
      r[i] = y[i] - f
      ar[i] = abs(r[i])
    end
    scale = max(0.3, 1.4826 * median(ar))
    local k = 1.345 * scale
    for i = 1, n do w[i] = abs(r[i]) <= k and 1 or k / abs(r[i]) end
  end
  return beta, scale
end

------------------------------------------------------------------------------
-- Filters and envelopes
------------------------------------------------------------------------------

local function norm(b0, b1, b2, a0, a1, a2)
  return { b0 = b0 / a0, b1 = b1 / a0, b2 = b2 / a0, a1 = a1 / a0, a2 = a2 / a0 }
end

local function run(x, n, c, y)
  local b0, b1, b2, a1, a2 = c.b0, c.b1, c.b2, c.a1, c.a2
  local x1, x2, y1, y2 = 0, 0, 0, 0
  for i = 1, n do
    local xn = x[i]
    local yn = b0 * xn + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
    x2, x1, y2, y1 = x1, xn, y1, yn
    y[i] = yn
  end
  return y
end

local function runBack(y, n, c)
  local b0, b1, b2, a1, a2 = c.b0, c.b1, c.b2, c.a1, c.a2
  local x1, x2, y1, y2 = 0, 0, 0, 0
  for i = n, 1, -1 do
    local xn = y[i]
    local yn = b0 * xn + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
    x2, x1, y2, y1 = x1, xn, y1, yn
    y[i] = yn
  end
  return y
end

--- ITU-R BS.1770 K-weighting at any sample rate.
function M.kWeight(x, n, fs)
  local w0 = 2 * pi * 1681.974450955533 / fs
  local A = 10 ^ (3.999843853973347 / 40)
  local alpha = sin(w0) / (2 * 0.7071752369554196)
  local cs, sa = cos(w0), 2 * math.sqrt(A) * alpha
  local shelf = norm(A * ((A + 1) + (A - 1) * cs + sa), -2 * A * ((A - 1) + (A + 1) * cs), A * ((A + 1) + (A - 1) * cs - sa),
    (A + 1) - (A - 1) * cs + sa, 2 * ((A - 1) - (A + 1) * cs), (A + 1) - (A - 1) * cs - sa)
  w0 = 2 * pi * 38.13547087602444 / fs
  alpha = sin(w0) / (2 * 0.5003270373238773)
  cs = cos(w0)
  local hp = norm((1 + cs) / 2, -(1 + cs), (1 + cs) / 2, 1 + alpha, -2 * cs, 1 - alpha)
  local y = run(x, n, shelf, {})
  return run(y, n, hp, y)
end

local function bandpass(fc, q, fs)
  local w0 = 2 * pi * fc / fs
  local alpha, cs = sin(w0) / (2 * q), cos(w0)
  return norm(alpha, 0, -alpha, 1 + alpha, -2 * cs, 1 - alpha)
end

--- Power in a note's harmonics, each band-passed forwards and backwards (no delay).
function M.harmonicPower(x, n, fs, f0)
  local pow = {}
  for i = 1, n do pow[i] = 0 end
  local bw = max(f0 * 0.5, 20)
  local bands = 0
  for h = 1, 12 do
    local fc = h * f0
    if fc > min(10000, fs * 0.45) or bands >= 8 then break end
    bands = bands + 1
    local c = bandpass(fc, fc / bw, fs)
    local y = runBack(run(x, n, c, {}), n, c)
    for i = 1, n do local v = y[i]; pow[i] = pow[i] + v * v end
  end
  return pow
end

--- Mean power in a centred window every `hop` seconds over samples [s0, s1) (0-based, as in engine.js).
function M.envelope(sig, len, fs, hop, win, s0, s1, squared)
  s0 = max(0, s0 or 0)
  s1 = min(len, s1 or len)
  local nfr = max(0, floor((s1 - s0) / (hop * fs)))
  local half = max(1, round(win * fs / 2))
  local lin, db = {}, {}
  local lo = max(0, s0 - half)
  local hi, sum = lo, 0
  for k = 0, nfr - 1 do
    local c = s0 + round(k * hop * fs)
    local a, b = max(0, c - half), min(len, c + half)
    while hi < b do local v = sig[hi + 1]; sum = sum + (squared and v or v * v); hi = hi + 1 end
    while lo < a do local v = sig[lo + 1]; sum = sum - (squared and v or v * v); lo = lo + 1 end
    local v = max(0, sum) / max(1, b - a)
    lin[k + 1] = v
    db[k + 1] = 10 * log10(v + 1e-12)
  end
  return { lin = lin, db = db, t0 = s0 / fs, hop = hop, n = nfr }
end

------------------------------------------------------------------------------
-- One note
------------------------------------------------------------------------------

--- Find one note's onset in [a, b] seconds of an envelope; a port of engine.js findOnset.
function M.findOnset(env, a, b, limit, o)
  local n = env.n
  if n == 0 then return nil end
  local e, lin = env.db, env.lin
  local function fr(t) return min(n - 1, max(0, round((t - env.t0) / env.hop))) end
  local function E(k) return e[k + 1] end
  local ka, kb = fr(a), fr(b)
  if kb <= ka then return nil end
  local d = max(1, round(0.005 / env.hop))
  local ks, best = -1, -math.huge
  for k = ka, kb do
    local r = E(min(n - 1, k + d)) - E(max(0, k - d))
    if r > best then best, ks = r, k end
  end
  if ks < 0 then return nil end
  local kLim = min(fr(limit), ks + round(0.15 / env.hop))
  local kp, pv = ks, E(ks)
  for k = ks, kLim do
    if E(k) > pv then pv, kp = E(k), k elseif E(k) < pv - 3 then break end
  end
  local kb0 = max(0, ks - round(0.06 / env.hop))
  local base = math.huge
  for k = kb0, ks do base = min(base, E(k)) end

  -- what was already sounding, projected forward as a steady decay and taken away
  local p0, p1 = max(0, ks - round(0.06 / env.hop)), ks - round(0.015 / env.hop)
  local slope, icept = 0, base
  if p1 - p0 >= 8 then
    local sx, sy, sxx, sxy, m = 0, 0, 0, 0, 0
    for k = p0, p1 do sx = sx + k; sy = sy + E(k); sxx = sxx + k * k; sxy = sxy + k * E(k); m = m + 1 end
    local den = m * sxx - sx * sx
    slope = den ~= 0 and (m * sxy - sx * sy) / den or 0
    icept = (sy - slope * sx) / m
    if slope > 0 then slope = 0; icept = sy / m end
  elseif p1 >= p0 then
    local sy = 0
    for k = p0, p1 do sy = sy + E(k) end
    icept = sy / (p1 - p0 + 1)
  end
  local function tail(k) return 10 ^ ((icept + slope * k) / 10) end
  local own = {}
  local ownPeak, kOwnPeak = 0, kp
  for k = kb0, max(kp, kb0) do
    local v = max(0, lin[k + 1] - tail(k))
    own[k] = v
    if k >= ks and v > ownPeak then ownPeak, kOwnPeak = v, k end
  end
  if ownPeak <= 0 then
    return { onset = env.t0 + ks * env.hop, peakDb = pv, baseDb = base, riseDb = 0, slope = best, atEdge = true, peakTime = env.t0 + ks * env.hop, loudestTime = env.t0 + ks * env.hop, attackTime = env.t0 + ks * env.hop, startTime = env.t0 + ks * env.hop }
  end
  local ownPeakDb = 10 * log10(ownPeak)
  local rise = ownPeakDb - (icept + slope * ks)
  -- where this note's own sound crosses `drop` dB below its peak, walking back from the peak
  local function crossing(drop)
    local function thrAt(k) return max(ownPeak * 10 ^ (-drop / 10), 0.5 * tail(k)) end
    local k = kOwnPeak
    while k > kb0 and own[k - 1] >= thrAt(k - 1) do k = k - 1 end
    local t = env.t0 + k * env.hop
    if k > kb0 then
      local a0, a1 = own[k - 1] - thrAt(k - 1), own[k] - thrAt(k)
      if a1 > a0 then t = env.t0 + (k - 1 + (-a0) / (a1 - a0)) * env.hop end
    end
    return t
  end
  local attackT, startT = crossing(o.attackDb), crossing(o.startDb)
  return {
    onset = o.alignTo == "start" and startT or attackT, attackTime = attackT, startTime = startT,
    -- when the attack is done: within 1 dB of its peak (the loudest moment itself wanders along a flat top)
    peakTime = crossing(1),
    peakDb = ownPeakDb, baseDb = base, riseDb = max(rise, ownPeakDb - base), slope = best,
    loudestTime = env.t0 + kOwnPeak * env.hop, atEdge = (ks == ka or ks == kb),
  }
end

--- Loudest 50 ms of [t0, t1], in dB.
function M.loudness(env, t0, t1)
  local n = env.n
  local k0 = max(0, round((t0 - env.t0) / env.hop))
  local k1 = min(n, round((t1 - env.t0) / env.hop))
  if k1 - k0 < 1 then return -math.huge end
  local L = min(k1 - k0, max(1, round(0.05 / env.hop)))
  local lin = env.lin
  local sum = 0
  for k = k0, k0 + L - 1 do sum = sum + lin[k + 1] end
  local best = sum
  for k = k0 + L, k1 - 1 do
    sum = sum + lin[k + 1] - lin[k - L + 1]
    if sum > best then best = sum end
  end
  return 10 * log10(best / L + 1e-12)
end

------------------------------------------------------------------------------
-- The test part
------------------------------------------------------------------------------

M.TEST_DEFAULTS = {
  low = 24, high = 96,         -- C0 to C6 (middle C is C3)
  levels = { 30, 60, 90, 120 }, -- velocities, or CC1 values when dynamics = "cc1"
  takes = 2,
  dynamics = "velocity",       -- "velocity" | "cc1"
  velocity = 100,              -- the velocity of every note when dynamics = "cc1"
  cc1 = 100,                   -- CC1 held during a velocity test
  spacing = 1.0,               -- seconds from one note to the next
  noteLength = 0.25,           -- seconds each note is held
  lead = 2.0,                  -- seconds before the first note (the switch goes in here)
  channel = 0,                 -- 0-15, unless the articulation names one
  send = nil,                  -- outputs that choose the articulation: { kind = "note"|"cc"|"program", ... } (npvf_maps.lua)
  outChannel = nil,            -- 1-16: the articulation is played on this channel
  switch = nil,                -- before 1.1: { type = "keyswitch"|"cc"|"program"|"channel", value = n, cc = n }
  expression = false,          -- then also play a few keys at falling CC11 values (learnExpression)
  legato = false,              -- then also play connected pairs of notes (learnLegato)
  skip = nil,                  -- { [pitch] = true }: keys never played (the instrument's keyswitches)
}

--- What to play: events and the notes to measure, in seconds. Notes on a key go up the range, then the next level.
--[[ The response to CC11 (engine.js EXPRESSION, learnExpression): a few keys spread over the range, since
     part of it may be silent, at each value, loudest first. Turned up, CC11 would swell the last note's
     tail into what looks like a new note. ]]
M.EXPRESSION = { values = { 127, 100, 75, 50, 25 }, keys = { 0.1, 0.3, 0.5, 0.7, 0.9 }, reactsDb = 3 }

local function expressionKeys(o)
  local keys, seen = {}, {}
  for _, f in ipairs(M.EXPRESSION.keys) do
    local p = round(o.low + f * (o.high - o.low))
    while o.skip and o.skip[p] and p < o.high do p = p + 1 end
    if not seen[p] and not (o.skip and o.skip[p]) then seen[p] = true; keys[#keys + 1] = p end
  end
  return keys
end

--[[ Legato (engine.js LEGATO, takeover, learnLegato): pairs of notes, the second begun just before the first
     ends. No octaves: an octave up has no harmonic of its own to be told by. ]]
M.LEGATO = { keys = { 0.1, 0.3, 0.5, 0.7, 0.9 }, intervals = { 1, -1, 2, -2, 4, -4, 7, -7, 10, -10 }, velocities = { 40, 100 }, held = 0.7, overlap = 0.06, rest = 0.8 }

local function legatoPairs(o)
  local pairs_, seen = {}, {}
  local function free(p) return p >= o.low and p <= o.high and not (o.skip and o.skip[p]) end
  for _, f in ipairs(M.LEGATO.keys) do
    local from = round(o.low + f * (o.high - o.low))
    while from < o.high and not free(from) do from = from + 1 end
    if not seen[from] and free(from) then
      seen[from] = true
      for _, d in ipairs(M.LEGATO.intervals) do if free(from + d) then pairs_[#pairs_ + 1] = { from = from, to = from + d } end end
    end
  end
  return pairs_
end

--- When a connected note takes over from the one before it: the middle of the crossover, followed on the
--- harmonics the two don't share. Returns nil, or onset, riseDb, atEdge. (engine.js takeover)
function M.takeover(read, fs, from, to, on, a, b)
  local f0, g0 = 440 * 2 ^ ((to - 69) / 12), 440 * 2 ^ ((from - 69) / 12)
  local bands, widest = {}, 0
  for h = 1, 16 do
    local fc = h * f0
    if fc > min(8000, fs * 0.45) then break end
    local gap = abs(max(1, round(fc / g0)) * g0 - fc)
    bands[#bands + 1] = { fc = fc, gap = gap }
    widest = max(widest, gap)
  end
  local need = min(60, 0.6 * widest)
  if need < 5 then return nil end
  local use = {}
  for _, q in ipairs(bands) do if q.gap >= need and #use < 6 then use[#use + 1] = q end end
  local blk = max(1, round(fs / 1000))
  local hop = blk / fs
  local w = max(1, round(max(0.006, 1 / need) / hop))
  local t0 = min(a, on - 0.1) - (w + 1) * hop
  local frames = math.ceil((b + 0.2 + (w + 1) * hop - t0) / hop)
  local x = read(t0, frames * blk)
  local win = {}
  for i = -w, w do win[i] = 0.5 + 0.5 * cos(pi * i / (w + 1)) end
  local lv = {}
  for k = 0, frames - 1 do lv[k] = 0 end
  for _, q in ipairs(use) do
    local re, im, dw = {}, {}, 2 * pi * q.fc / fs
    local c1, s1 = cos(dw), sin(dw)
    for k = 0, frames - 1 do
      local at = k * blk
      local c, s, r, m = cos(dw * at), sin(dw * at), 0, 0
      for i = 1, blk do
        local v = x[at + i]
        r, m = r + v * c, m - v * s
        c, s = c * c1 - s * s1, s * c1 + c * s1
      end
      re[k], im[k] = r, m
    end
    for k = w, frames - w - 1 do
      local r, m = 0, 0
      for i = -w, w do local g = win[i]; r = r + g * re[k + i]; m = m + g * im[k + i] end
      lv[k] = lv[k] + r * r + m * m
    end
  end
  for k = 0, frames - 1 do lv[k] = lv[k] ^ 0.5 end
  local function fr(t) return max(w, min(frames - w - 1, round((t - t0) / hop - 0.5))) end
  local ka, kb = fr(a), fr(b)
  local ks, best = ka, -math.huge
  for k = ka, kb do
    local r = lv[min(frames - w - 1, k + 5)] - lv[max(w, k - 5)]
    if r > best then best, ks = r, k end
  end
  local before = {}
  for k = fr(on - 0.1), fr(on) do before[#before + 1] = lv[k] end
  local base, top = median(before), 0
  for k = ks, fr(t0 + (ks + 0.5) * hop + 0.15) do top = max(top, lv[k]) end
  local mid, k = (base + top) / 2, ks
  while k < frames - w - 1 and lv[k] < mid do k = k + 1 end
  while k > w and lv[k - 1] >= mid do k = k - 1 end
  local f = k > w and lv[k] > lv[k - 1] and (mid - lv[k - 1]) / (lv[k] - lv[k - 1]) or 1
  return t0 + (k - 1 + f + 0.5) * hop, 20 * log(top / max(base, 1e-12)) / log(10), k <= ka + 1 or k >= kb - 1
end

--- One pair of the test, measured. The first note must have sounded, or the second joined nothing.
local function measurePair(read, fs, q, o)
  local onset, rise, edge = M.takeover(read, fs, q.from, q.pitch, q.t, q.t - 0.01, q.t + o.maxDelayMs / 1000)
  local r = { from = q.from, pitch = q.pitch, vel = q.vel, found = false }
  if not onset then return r end
  local function level(t)
    local n = round(0.05 * fs)
    local x, sum = read(t, n), 0
    for i = 1, n do sum = sum + x[i] * x[i] end
    return sum / n
  end
  r.found = rise >= 10 and not edge and level(q.t - 0.06) > 10 * level(q.fromT - 0.055)
  r.delay = onset - q.t
  return r
end

function M.learnLegato(rows)
  local groups, order = {}, {}
  for _, r in ipairs(rows) do
    if r.found then
      local k = r.from .. ":" .. r.pitch .. ":" .. r.vel
      if not groups[k] then groups[k] = {}; order[#order + 1] = k end
      table.insert(groups[k], r)
    end
  end
  local list = {}
  for _, k in ipairs(order) do
    local g, d = groups[k], {}
    local lo, hi = math.huge, -math.huge
    for i, r in ipairs(g) do d[i] = r.delay; lo = min(lo, r.delay); hi = max(hi, r.delay) end
    list[#list + 1] = { from = g[1].from, pitch = g[1].pitch, vel = g[1].vel, takes = #g,
      delayMs = floor(median(d) * 100000 + 0.5) / 100, spreadMs = floor((hi - lo) * 100000 + 0.5) / 100 }
  end
  if #list < 4 then return nil end
  table.sort(list, function(a, b)
    if a.from ~= b.from then return a.from < b.from end
    if a.pitch ~= b.pitch then return a.pitch < b.pitch end
    return a.vel < b.vel
  end)
  return { transitions = list, heldMs = M.LEGATO.held * 1000, overlapMs = M.LEGATO.overlap * 1000 }
end

function M.learnExpression(rows)
  local byKey, order = {}, {}
  for _, r in ipairs(rows) do
    if r.found and r.loudDb > -math.huge then
      if not byKey[r.pitch] then byKey[r.pitch] = {}; order[#order + 1] = r.pitch end
      local k = byKey[r.pitch]
      k[r.cc11] = k[r.cc11] or {}
      table.insert(k[r.cc11], r.loudDb)
    end
  end
  local keys = {}
  for _, p in ipairs(order) do if byKey[p][127] then keys[#keys + 1] = byKey[p] end end
  local points, above = {}, 0
  for _, value in ipairs(M.EXPRESSION.values) do
    local d = {}
    for _, k in ipairs(keys) do if k[value] then d[#d + 1] = median(k[value]) - median(k[127]) end end
    if #d > 0 and #d >= #keys / 2 then -- else too quiet to hear
      above = min(above, median(d)) -- never louder than at a higher value: that would be chance
      table.insert(points, 1, { value = value, db = floor(above * 100 + 0.5) / 100 })
    end
  end
  if #points >= 2 then return { points = points, keys = #keys } end
end

function M.testLayout(opts)
  local o = {}
  for k, v in pairs(M.TEST_DEFAULTS) do o[k] = v end
  for k, v in pairs(opts or {}) do o[k] = v end
  local ev, notes = {}, {}
  local chan = o.channel or 0
  -- what chooses the articulation: `send` (outputs, from a map) and `outChannel` (1-16), or a single `switch`
  local send = o.send
  local sw = o.switch
  if not send and sw then
    send = {}
    if sw.type == "keyswitch" then send[1] = { kind = "note", pitch = sw.value, vel = sw.vel or 100 }
    elseif sw.type == "cc" then send[1] = { kind = "cc", cc = sw.cc or 32, value = sw.value }
    elseif sw.type == "program" then send[1] = { kind = "program", value = sw.value }
    elseif sw.type == "channel" then o.outChannel = sw.value end
  end
  if o.outChannel then chan = max(0, min(15, o.outChannel - 1)) end
  for i, out in ipairs(send or {}) do
    local t = o.lead / 2 + (i - 1) * 0.01
    if out.kind == "note" then ev[#ev + 1] = { t = t, kind = "note", chan = chan, pitch = out.pitch, vel = out.vel or 100, len = 0.125 }
    elseif out.kind == "cc" then ev[#ev + 1] = { t = t, kind = "cc", chan = chan, cc = out.cc, value = out.value }
    elseif out.kind == "program" then ev[#ev + 1] = { t = t, kind = "program", chan = chan, value = out.value } end
  end
  if o.dynamics ~= "cc1" then ev[#ev + 1] = { t = o.lead / 4, kind = "cc", chan = chan, cc = 1, value = o.cc1 } end
  if o.expression then ev[#ev + 1] = { t = o.lead / 4, kind = "cc", chan = chan, cc = 11, value = 127 } end
  local t = o.lead
  for _, level in ipairs(o.levels) do
    for p = o.low, o.high do
      for _ = 1, (o.skip and o.skip[p]) and 0 or o.takes do
        local vel = level
        if o.dynamics == "cc1" then
          vel = o.velocity
          ev[#ev + 1] = { t = t - min(0.25, o.spacing / 4), kind = "cc", chan = chan, cc = 1, value = level }
        end
        ev[#ev + 1] = { t = t, kind = "note", chan = chan, pitch = p, vel = vel, len = o.noteLength }
        notes[#notes + 1] = { t = t, tEnd = t + o.noteLength, pitch = p, vel = vel, level = level }
        t = t + o.spacing
      end
    end
  end
  if o.expression then
    local ahead = min(0.25, o.spacing / 4)
    local level = o.levels[floor(#o.levels / 2) + 1]
    local vel = level
    if o.dynamics == "cc1" then
      vel = o.velocity
      ev[#ev + 1] = { t = t - ahead, kind = "cc", chan = chan, cc = 1, value = level }
    end
    for _, value in ipairs(M.EXPRESSION.values) do
      ev[#ev + 1] = { t = t - ahead, kind = "cc", chan = chan, cc = 11, value = value }
      for _, p in ipairs(expressionKeys(o)) do
        for _ = 1, o.takes do
          ev[#ev + 1] = { t = t, kind = "note", chan = chan, pitch = p, vel = vel, len = o.noteLength }
          notes[#notes + 1] = { t = t, tEnd = t + o.noteLength, pitch = p, vel = vel, level = level, cc11 = value }
          t = t + o.spacing
        end
      end
    end
    ev[#ev + 1] = { t = t + 1, kind = "cc", chan = chan, cc = 11, value = 127 } -- for the next articulation
  end
  local joined
  if o.legato then
    joined = {}
    local g = M.LEGATO
    t = t + 1.5
    if o.dynamics == "cc1" then ev[#ev + 1] = { t = t - 0.25, kind = "cc", chan = chan, cc = 1, value = o.levels[floor(#o.levels / 2) + 1] } end
    for _, v in ipairs(g.velocities) do
      for _, q in ipairs(legatoPairs(o)) do
        for _ = 1, o.takes do
          ev[#ev + 1] = { t = t, kind = "note", chan = chan, pitch = q.from, vel = v, len = g.held + g.overlap }
          ev[#ev + 1] = { t = t + g.held, kind = "note", chan = chan, pitch = q.to, vel = v, len = g.held }
          joined[#joined + 1] = { fromT = t, t = t + g.held, from = q.from, pitch = q.to, vel = v }
          t = t + 2 * g.held + g.rest
        end
      end
    end
  end
  return { events = ev, notes = notes, pairs = joined, length = t + 1.5, options = o }
end

function M.testSeconds(opts)
  local o = {}
  for k, v in pairs(M.TEST_DEFAULTS) do o[k] = v end
  for k, v in pairs(opts or {}) do o[k] = v end
  local keys = 0
  for p = o.low, o.high do if not (o.skip and o.skip[p]) then keys = keys + 1 end end
  local n = (keys * #o.levels + (o.expression and #expressionKeys(o) * #M.EXPRESSION.values or 0)) * o.takes
  local sec = o.lead + n * o.spacing + 1.5
  if o.legato then
    local pairs_ = #legatoPairs(o) * #M.LEGATO.velocities * o.takes
    n, sec = n + 2 * pairs_, sec + 1.5 + pairs_ * (2 * M.LEGATO.held + M.LEGATO.rest)
  end
  return sec, n
end

local function measureNote(read, fs, note, nextT, o, whole)
  local maxDelay = o.maxDelayMs / 1000
  local gap = nextT and (nextT - note.t) or math.huge
  local a = note.t - 0.01
  local b = min(note.t + maxDelay, note.t + gap / 2)
  local limit = nextT and (nextT - 0.005) or (note.t + maxDelay + 0.3)
  local segA = a - 0.22
  local segB = min(max(limit, b) + 0.45, b + 0.6) + 0.1
  local n = max(1, round((segB - segA) * fs))
  local x = read(segA, n)
  local s0 = round(0.1 * fs)
  local s1 = n - round(0.1 * fs)
  local kw = M.kWeight(x, n, fs)
  local benv = M.envelope(kw, n, fs, HOP, 0.003, s0, s1)
  benv.t0 = benv.t0 + segA
  local env, on
  if whole then
    env, on = benv, "whole sound"
  else
    local f0 = 440 * 2 ^ ((note.pitch - 69) / 12)
    local pow = M.harmonicPower(x, n, fs, f0)
    env = M.envelope(pow, n, fs, HOP, max(0.003, 0.5 / f0), s0, s1, true)
    env.t0 = env.t0 + segA
    on = "harmonics"
  end
  local r = M.findOnset(env, a, b, limit, o)
  local res = { measuredOn = on, found = false }
  if not (r and r.riseDb >= o.minRiseDb and r.slope >= 1) then return res, env end
  res.found = true
  res.onset = r.onset
  res.delay = r.onset - note.t
  res.startDelay = r.startTime - note.t
  res.attackDelay = r.attackTime - note.t
  res.peakDelay = r.peakTime - note.t
  res.atEdge = r.atEdge
  if not whole then
    local k = min(benv.n - 1, max(0, round((r.loudestTime - benv.t0) / benv.hop)))
    res.harmonicShareDb = r.peakDb - benv.db[k + 1]
  end
  return res, env
end

--[[ Measure every test note. `read(t, n)` returns n mono samples starting t
     seconds into the render (zeros outside it). `yield`, if given, is called
     after each note with (done, total) - the window passes coroutine.yield so
     REAPER stays responsive.
     `opts.pairs`: the layout's connected pairs, if it has them.
     Returns { notes, expression, legato, stats, model, warnings }. ]]
function M.measure(read, fs, notes, opts, yield)
  local o = {}
  for k, v in pairs(M.DEFAULTS) do o[k] = v end
  for k, v in pairs(opts or {}) do o[k] = v end
  local joined, legato = o.pairs or {}, {}
  o.pairs = nil
  local all = #notes
  local total = all + #joined
  local results = {}
  local function pass(whole)
    for i, nt in ipairs(notes) do
      local nextT = notes[i + 1] and notes[i + 1].t or nil
      local r, env = measureNote(read, fs, nt, nextT, o, whole)
      results[i] = r
      r._env = env
      if yield then yield(i, total) end
    end
  end
  pass(o.method == "whole")
  if o.method == "auto" then
    local found, shares, main = 0, {}, 0
    for i, r in ipairs(results) do
      if not notes[i].cc11 then main = main + 1 end
      if r.found and not notes[i].cc11 then found = found + 1; shares[#shares + 1] = r.harmonicShareDb end
    end
    local share = median(shares)
    if found < main / 2 or share < -12 then
      local keep = results
      results = {}
      pass(true)
      local again = 0
      for i, r in ipairs(results) do if r.found and not notes[i].cc11 then again = again + 1 end end
      if not (share < -12 or again > found) then results = keep end
    end
  end

  -- loudness: from the onset to the note's end, the next onset, or 400 ms
  for i, r in ipairs(results) do
    local nt = notes[i]
    if r.found then
      local stop = r.onset + min(0.4, max(0.05, nt.tEnd - nt.t))
      local nx = results[i + 1]
      if nx and nx.found then stop = min(stop, nx.onset) elseif notes[i + 1] then stop = min(stop, notes[i + 1].t) end
      stop = max(stop, r.onset + 0.01)
      r.loudDb = M.loudness(r._env, r.onset, stop)
    end
  end
  for _, r in ipairs(results) do r._env = nil end

  for i, q in ipairs(joined) do
    legato[i] = measurePair(read, fs, q, o)
    if yield then yield(all + i, total) end
  end

  -- the expression test's notes tell of CC11 only, and are kept apart
  local expression, kept, keptNotes = {}, {}, {}
  for i, r in ipairs(results) do
    if notes[i].cc11 then
      r.pitch, r.cc11 = notes[i].pitch, notes[i].cc11
      expression[#expression + 1] = r
    else kept[#kept + 1] = r; keptNotes[#keptNotes + 1] = notes[i] end
  end
  results, notes = kept, keptNotes

  -- expected loudness from the level and the key
  local found = {}
  for i, r in ipairs(results) do
    r.pitch, r.vel, r.level, r.t = notes[i].pitch, notes[i].vel, notes[i].level, notes[i].t
    if r.found and r.loudDb > -math.huge then found[#found + 1] = r end
  end
  local model = { fitted = false, terms = {} }
  local warnings = {}
  if #found >= 6 then
    local function varies(key)
      local v = {}
      for i, r in ipairs(found) do v[i] = r[key] end
      return M.stdev(v) > 2
    end
    local lo, hi = math.huge, -math.huge
    for _, r in ipairs(found) do lo = min(lo, r.pitch); hi = max(hi, r.pitch) end
    local terms = { { name = "level", f = function() return 1 end } }
    if o.dynamics == "cc1" then
      if varies("level") then terms[#terms + 1] = { name = "CC1", f = function(r) return r.level end } end
    elseif varies("vel") then
      terms[#terms + 1] = { name = "velocity", f = function(r) return r.vel end }
    end
    if hi - lo >= 3 then terms[#terms + 1] = { name = "pitch", f = function(r) return (r.pitch - 60) / 12 end } end
    if hi - lo >= 12 and #found >= 12 then terms[#terms + 1] = { name = "pitch²", f = function(r) return ((r.pitch - 60) / 12) ^ 2 end } end
    local X, y = {}, {}
    for i, r in ipairs(found) do
      X[i] = {}
      for j, t in ipairs(terms) do X[i][j] = t.f(r) end
      y[i] = r.loudDb
    end
    local beta, scale = M.robustFit(X, y)
    if beta then
      model.fitted, model.scaleDb = true, scale
      for j, t in ipairs(terms) do
        model.terms[j] = { name = t.name, coef = beta[j] }
        if t.name == "velocity" and beta[j] >= 0.05 and beta[j] <= 1.5 then model.dbPerVelocity = beta[j] end
      end
      for i, r in ipairs(found) do
        local e = 0
        for j = 1, #terms do e = e + X[i][j] * beta[j] end
        r.expectedDb, r.deviationDb = e, r.loudDb - e
      end
    end
  else
    warnings[#warnings + 1] = "Fewer than six notes were found, too few to judge which are too loud or too quiet."
  end

  -- worth a look
  for _, r in ipairs(results) do
    if r.found then
      local same = {}
      for _, q in ipairs(results) do if q ~= r and q.found and q.pitch == r.pitch then same[#same + 1] = q.delay end end
      r.check = r.atEdge or (#same >= 2 and abs(r.delay - median(same)) > 0.015)
    end
  end

  local delays = {}
  for _, r in ipairs(found) do delays[#delays + 1] = r.delay end
  return {
    notes = results, expression = expression, legato = legato, model = model, warnings = warnings, options = o,
    stats = {
      notes = #notes, found = #found,
      medianMs = median(delays) * 1000,
      minMs = (#delays > 0 and select(1, minmax(delays)) or 0 / 0) * 1000,
      maxMs = (#delays > 0 and select(2, minmax(delays)) or 0 / 0) * 1000,
    },
  }
end

local function r2(x) return floor(x * 100 + 0.5) / 100 end

M.PROFILE_VERSION = 2

--[[ A profile in the format the page reads (engine.js checkProfile), with
     everything the test found, for scripts to come. docs/profile-format.md
     describes every field. `meta`: instrument, articulation, library,
     plugin, send, outChannel, program, category, source, test (the layout's
     options), sampleRate. ]]
function M.learnProfile(result, meta)
  meta = meta or {}
  local groups, order = {}, {}
  for _, r in ipairs(result.notes) do
    if r.found then
      local k = r.pitch .. ":" .. r.level
      if not groups[k] then groups[k] = {}; order[#order + 1] = k end
      local g = groups[k]
      g[#g + 1] = r
    end
  end
  local function ms(g, key)
    local v = {}
    for _, r in ipairs(g) do if r[key] then v[#v + 1] = r[key] end end
    return #v > 0 and r2(median(v) * 1000) or nil
  end
  local entries = {}
  for _, k in ipairs(order) do
    local g = groups[k]
    local d, l, dev, takes = {}, {}, {}, {}
    for i, r in ipairs(g) do d[i] = r.delay; l[i] = r.loudDb; dev[i] = r.deviationDb or 0; takes[i] = r2(r.delay * 1000) end
    local lo, hi = minmax(d)
    local loudLo, loudHi = minmax(l)
    local atEdge
    for _, r in ipairs(g) do if r.atEdge then atEdge = true end end
    entries[#entries + 1] = {
      pitch = g[1].pitch, vel = g[1].level,
      delayMs = r2(median(d) * 1000), startMs = ms(g, "startDelay"), attackMs = ms(g, "attackDelay"), peakMs = ms(g, "peakDelay"),
      loudDb = r2(median(l)), deviationDb = r2(median(dev)),
      spreadMs = r2((hi - lo) * 1000), spreadDb = r2(loudHi - loudLo), takes = #g, takesMs = takes, atEdge = atEdge,
    }
  end
  table.sort(entries, function(a, b) return a.pitch < b.pitch or (a.pitch == b.pitch and a.vel < b.vel) end)
  if #entries == 0 then return nil, "No test notes were found in the render." end

  -- keys never heard at any level: outside the patch's range, or silent there
  local heard, played = {}, {}
  for _, r in ipairs(result.notes) do
    played[r.pitch] = true
    if r.found then heard[r.pitch] = true end
  end
  local silent, low, high = {}, math.huge, -math.huge
  for p in pairs(played) do
    if heard[p] then low = min(low, p); high = max(high, p) else silent[#silent + 1] = p end
  end
  table.sort(silent)
  local notFound = {}
  for _, r in ipairs(result.notes) do if not r.found then notFound[#notFound + 1] = { pitch = r.pitch, vel = r.level } end end

  -- the summary a later script can read at a glance
  local all, byLevel, spreads, levels = {}, {}, {}, {}
  for _, e in ipairs(entries) do
    all[#all + 1] = e.delayMs
    if e.takes > 1 then spreads[#spreads + 1] = e.spreadMs end
    if not byLevel[e.vel] then byLevel[e.vel] = {}; levels[#levels + 1] = e.vel end
    table.insert(byLevel[e.vel], e.delayMs)
  end
  table.sort(levels)
  local perLevel = {}
  for _, v in ipairs(levels) do perLevel[#perLevel + 1] = { level = v, delayMs = r2(median(byLevel[v])) } end
  local dLo, dHi = minmax(all)
  local loudKeys, seen = {}, {}
  for _, e in ipairs(entries) do
    if math.abs(e.deviationDb) >= 1.5 and not seen[e.pitch] then seen[e.pitch] = true; loudKeys[#loudKeys + 1] = e.pitch end
  end

  local instrument = meta.instrument
  local name = meta.name or table.concat((function()
    local parts = {}
    if meta.library and meta.library ~= "" then parts[#parts + 1] = meta.library end
    parts[#parts + 1] = instrument or "Untitled"
    if meta.articulation and meta.articulation ~= "" then parts[#parts + 1] = meta.articulation end
    return parts
  end)(), " - ")
  return {
    kind = "note-position-volume-fixer/profile", version = M.PROFILE_VERSION,
    name = name, library = (meta.library ~= "" and meta.library) or nil, instrument = instrument,
    articulation = meta.articulation, plugin = meta.plugin, category = meta.category,
    send = meta.send, channel = meta.outChannel, program = meta.program, switch = meta.switch, source = meta.source,
    dynamics = result.options.dynamics or "velocity",
    created = meta.created or os.date("!%Y-%m-%dT%H:%M:%SZ"),
    measuredIn = meta.measuredIn or "REAPER", measuredBy = meta.measuredBy,
    sampleRate = meta.sampleRate,
    alignTo = result.options.alignTo, attackDb = result.options.attackDb, startDb = result.options.startDb,
    test = meta.test,
    dbPerVelocity = result.model.dbPerVelocity,
    expression = M.learnExpression(result.expression or {}),
    legato = M.learnLegato(result.legato or {}),
    range = { low = low, high = high }, silentKeys = silent,
    summary = {
      notes = result.stats.notes, found = result.stats.found,
      medianMs = r2(median(all)), minMs = dLo, maxMs = dHi,
      roundRobinSpreadMs = #spreads > 0 and r2(median(spreads)) or nil,
      byLevel = perLevel, offKeys = loudKeys,
    },
    notFound = notFound,
    entries = entries,
  }
end

return M

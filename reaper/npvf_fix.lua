--[[ Fixing notes from profiles: which articulation each note plays, how late
     its sound will be, and what to change. Plain Lua, no REAPER.

     A port of engine.js's profileAt() and plan() for profiles, with one
     addition the page doesn't have: several profiles for one instrument,
     each note taking the one its articulation switch chose (a keyswitch, a
     CC value, a program change or a MIDI channel).

     Times are seconds. The window turns them into PPQ.
]]

local F = {}

local floor, max, min, abs = math.floor, math.max, math.min, math.abs
local function round(x) return floor(x + 0.5) end
local function clamp(x, lo, hi) return max(lo, min(hi, x)) end

F.DEFAULTS = {
  timing = true,
  strength = 1,          -- 0..1 of the measured delay
  targetMs = 0,          -- land this many ms after the grid
  moveEnds = true,
  volume = "auto",       -- "auto" (velocity, or CC11 for CC1 profiles) | "velocity" | "cc11" | "off"
  toleranceDb = 1,
  dbPerVelocity = nil,   -- nil: the profile's, else 0.25
  cc11Base = 100,
  dbPerCC = 0.3,
  keyswitchMax = -1,     -- notes at or below are keyswitches too, whatever the profiles say
  minConfidence = "low", -- "low": fix every note | "medium" | "high": leave notes rated lower alone
  lookbackSec = 0.125,   -- keyswitches this far before a note move with it
}

--- Delay and loudness deviation for any key and level, between the measured ones (engine.js profileAt).
function F.profileAt(p, pitch, vel)
  local pitches, seen = {}, {}
  for _, e in ipairs(p.entries) do
    if not seen[e.pitch] then seen[e.pitch] = true; pitches[#pitches + 1] = e.pitch end
  end
  table.sort(pitches)
  local first, last = pitches[1], pitches[#pitches]
  local lo, hi = first, last
  for _, q in ipairs(pitches) do if q <= pitch then lo = q end end
  for i = #pitches, 1, -1 do if pitches[i] >= pitch then hi = pitches[i] end end
  if pitch < first then lo, hi = first, first end
  if pitch > last then lo, hi = last, last end
  local function atKey(q)
    local row = {}
    for _, e in ipairs(p.entries) do if e.pitch == q then row[#row + 1] = e end end
    table.sort(row, function(a, b) return a.vel < b.vel end)
    local a, b = row[1], row[#row]
    for _, e in ipairs(row) do if e.vel <= vel then a = e end end
    for i = #row, 1, -1 do if row[i].vel >= vel then b = row[i] end end
    if vel < row[1].vel then a, b = row[1], row[1] end
    if vel > row[#row].vel then a, b = row[#row], row[#row] end
    local f = (b.vel == a.vel) and 0 or (vel - a.vel) / (b.vel - a.vel)
    return a.delayMs + f * (b.delayMs - a.delayMs), a.deviationDb + f * (b.deviationDb - a.deviationDb)
  end
  local dA, vA = atKey(lo)
  local dB, vB = atKey(hi)
  local f = (hi == lo) and 0 or (pitch - lo) / (hi - lo)
  return {
    delayMs = dA + f * (dB - dA),
    deviationDb = (lo == pitch) and vA or ((hi == pitch) and vB or 0),
    outside = pitch < first or pitch > last,
  }
end

-- How far a correction can be trusted (engine.js CONFIDENCE, docs/decisions/0013).
F.LEVEL = { low = 0, medium = 1, high = 2 }
local MS, DB = { 8, 25 }, { 2, 5 }
local function byLimits(x, l) return x > l[2] and "low" or x > l[1] and "medium" or "high" end

--- How far a profile can be trusted for a key and level: "high", "medium" or "low", and why.
--- `volume`: its loudness is being corrected too. (engine.js profileConfidence)
function F.confidence(p, pitch, vel, volume)
  local rows, pitches = {}, {}
  for _, e in ipairs(p.entries) do
    if not rows[e.pitch] then rows[e.pitch] = {}; pitches[#pitches + 1] = e.pitch end
    table.insert(rows[e.pitch], e)
  end
  table.sort(pitches)
  local first, last = pitches[1], pitches[#pitches]
  local near = clamp(pitch, first, last)
  local lo, hi = first, last
  for _, q in ipairs(pitches) do if q <= near then lo = q end end
  for i = #pitches, 1, -1 do if pitches[i] >= near then hi = pitches[i] end end
  local used, far = {}, 0
  -- between two measurements that differ, the truth could be either: the share of the gap that's in doubt
  local function between(f, a, b) return min(f, 1 - f) * abs(a - b) end
  local function atKey(q)
    local row = rows[q]
    table.sort(row, function(a, b) return a.vel < b.vel end)
    local v = clamp(vel, row[1].vel, row[#row].vel)
    far = max(far, abs(vel - v))
    local a, b = row[1], row[#row]
    for _, e in ipairs(row) do if e.vel <= v then a = e end end
    for i = #row, 1, -1 do if row[i].vel >= v then b = row[i] end end
    local f = a.vel == b.vel and 0 or (v - a.vel) / (b.vel - a.vel)
    used[#used + 1] = a
    if b ~= a then used[#used + 1] = b end
    return a.delayMs + f * (b.delayMs - a.delayMs), between(f, a.delayMs, b.delayMs)
  end
  local msA, gap = atKey(lo)
  if hi ~= lo then
    local msB, gapB = atKey(hi)
    gap = max(gap, gapB) + between((near - lo) / (hi - lo), msA, msB)
  end
  local spread, spreadDb, once, edge, missed, unsaid = 0, 0, false, false, false, false
  for _, e in ipairs(used) do
    spread, spreadDb = max(spread, e.spreadMs or 0), max(spreadDb, e.spreadDb or 0)
    if not e.spreadDb then unsaid = true end
    if (e.takes or 0) < 2 then once = true end
    if e.atEdge then edge = true end
    for _, m in ipairs(p.notFound or {}) do if m.pitch == e.pitch and m.vel == e.vel then missed = true end end
  end
  local best, why = "high", ""
  local function rate(level, reason) if F.LEVEL[level] < F.LEVEL[best] then best, why = level, reason end end
  if pitch < first or pitch > last then rate("low", "it is outside the keys measured") end
  if edge then rate("low", "the test found it at the edge of where it could be") end
  rate(byLimits(spread + gap, MS), spread >= gap and string.format("takes of it differ by %d ms", round(spread))
    or string.format("the measurements either side of it differ, by up to %d ms", round(gap)))
  if volume then rate(byLimits(spreadDb, DB), string.format("takes of it differ by %.1f dB", spreadDb)) end
  if missed then rate("medium", "some takes of it were not heard") end
  if once then rate("medium", "it was measured only once") end
  -- profiles from before 1.2 don't have it: not knowing isn't the same as no difference
  if volume and unsaid then rate("medium", "the profile doesn't say how much its loudness varies: measure the patch again") end
  if lo ~= hi then rate("medium", "its own key was not measured") end
  if far > 20 then rate("medium", "it is well beyond the levels measured") end
  return best, why
end

--- What a profile needs to be in force, from its outputs (`send`, `channel`, a Reaticulate `program`)
--- or, for profiles saved before 1.1, its single `switch`.
function F.conditions(p)
  local c = { notes = {}, ccs = {}, programs = {}, channel = p.channel, reaticulate = p.program }
  local send = p.send
  if not send and p.switch and p.switch.type then
    local sw = p.switch
    send = {}
    if sw.type == "keyswitch" then send[1] = { kind = "note", pitch = sw.value, vel = sw.vel or 127 }
    elseif sw.type == "cc" then send[1] = { kind = "cc", cc = sw.cc or 32, value = sw.value }
    elseif sw.type == "program" then send[1] = { kind = "program", value = sw.value }
    elseif sw.type == "channel" then c.channel = sw.value end
  end
  for _, o in ipairs(send or {}) do
    if o.kind == "note" then c.notes[#c.notes + 1] = o
    elseif o.kind == "cc" then c.ccs[#c.ccs + 1] = o
    elseif o.kind == "program" then c.programs[#c.programs + 1] = o.value end
  end
  c.count = #c.notes + #c.ccs + #c.programs + (c.channel and 1 or 0)
  return c
end

--[[ Which articulation is in force, as a part plays.

     Keyswitches latch. A map can need several at once (VSL's Synchron
     dimension trees: C0 + F#1 + F6), so the state is a set of keys held "on",
     and pressing a key turns off only the keys it can't be combined with -
     two keys can be combined if some articulation uses both. A key whose
     velocity matters (Spitfire's UACC KS: one key, the velocity chooses) is
     told apart by its velocity. ]]
local function Switches(profiles)
  local S = { conds = {}, velMatters = {}, keyswitchPitch = {} }
  local vels = {}
  for i, p in ipairs(profiles) do
    S.conds[i] = F.conditions(p)
    for _, o in ipairs(S.conds[i].notes) do
      S.keyswitchPitch[o.pitch] = true
      vels[o.pitch] = vels[o.pitch] or {}
      vels[o.pitch][o.vel or 127] = true
    end
  end
  for pitch, set in pairs(vels) do
    local n = 0
    for _ in pairs(set) do n = n + 1 end
    if n > 1 then S.velMatters[pitch] = true end
  end
  function S.key(pitch, vel) return S.velMatters[pitch] and (pitch .. ":" .. (vel or 127)) or tostring(pitch) end
  local together = {}
  for _, c in ipairs(S.conds) do
    for _, a in ipairs(c.notes) do
      for _, b in ipairs(c.notes) do together[S.key(a.pitch, a.vel) .. "|" .. S.key(b.pitch, b.vel)] = true end
    end
  end
  function S.combinable(a, b) return a == b or together[a .. "|" .. b] end
  return S
end
F.Switches = Switches

--- What a profile knows of its patch's CC11: nil if it wasn't measured, else { points, rangeDb, reacts }
--- (engine.js expressionOf).
function F.expressionOf(p)
  local e = p and p.expression
  if type(e) ~= "table" or type(e.points) ~= "table" then return nil end
  local points = {}
  for _, q in ipairs(e.points) do if tonumber(q.value) and tonumber(q.db) then points[#points + 1] = q end end
  if #points < 2 then return nil end
  table.sort(points, function(a, b) return a.value < b.value end)
  local range = points[#points].db - points[1].db
  return { points = points, rangeDb = range, reacts = range >= 3 }
end

local function ccDb(points, v)
  local i = 2
  while i < #points and points[i].value < v do i = i + 1 end
  local a, b = points[i - 1], points[i]
  return a.db + (v - a.value) * (b.db - a.db) / (b.value - a.value)
end
local function ccAtDb(points, db)
  local best, off = 1, math.huge
  for v = 1, 127 do
    local x = abs(ccDb(points, v) - db)
    if x < off - 1e-9 then off, best = x, v end
  end
  return best
end

--- A CC11 value, corrected as much as the note that began at `base` and needs `d` more. With the patch's
--- measured response (`points`) `d` is dB; without it, steps: the same above `base`, in proportion below.
--- Either way a fade still reaches silence (engine.js correctedCC).
local function correctedCC(v, base, d, points)
  if points then
    if d == 0 or v <= 0 then return max(0, v) end
    local low = points[1].value
    if v >= low then return ccAtDb(points, ccDb(points, v) + d) end
    return min(127, round(v * ccAtDb(points, points[1].db + d) / low))
  end
  local x = v < base and v * (base + d) / base or (v == 0 and 0 or v + d)
  return clamp(round(x), 0, 127)
end

--- The value of a controller at time t from its events in time order. A point with a REAPER curve shape
--- slopes to the next one (read as a straight line). Also returns that shape while on a slope.
local function curveAt(points, t, default)
  local a, b
  for _, x in ipairs(points) do
    if x.t > t + 1e-9 then b = x; break end
    a = x
  end
  if not a then return default end
  if b and (a.shape or 0) ~= 0 and t > a.t + 1e-9 then
    return round(a.value + (b.value - a.value) * (t - a.t) / (b.t - a.t)), a.shape
  end
  return a.value
end

--- How late a note connected to one at `from` is heard, between the transitions measured (engine.js legatoAt).
--- Returns nil if none were, else { delayMs, gap, spread, once, widest }.
function F.legatoAt(p, from, to, vel)
  local all = {}
  for _, q in ipairs(type(p.legato) == "table" and p.legato.transitions or {}) do
    if (q.pitch > q.from) == (to > from) and tonumber(q.delayMs) then all[#all + 1] = q end
  end
  if #all == 0 then return nil end
  local axes = { function(q) return q.from end, function(q) return q.vel end, function(q) return abs(q.pitch - q.from) end }
  local at = { from, vel, abs(to - from) }
  local r = { spread = 0, once = false, widest = 0 }
  for _, q in ipairs(all) do r.widest = max(r.widest, axes[3](q)) end
  local function mix(rows, i)
    if i == 4 then
      r.spread = max(r.spread, rows[1].spreadMs or 0)
      if (rows[1].takes or 0) < 2 then r.once = true end
      return rows[1].delayMs, 0
    end
    local axis, first, last = axes[i], math.huge, -math.huge
    for _, q in ipairs(rows) do first = min(first, axis(q)); last = max(last, axis(q)) end
    local x = clamp(at[i], first, last)
    local lo, hi = first, last
    for _, q in ipairs(rows) do
      local v = axis(q)
      if v <= x then lo = max(lo, v) end
      if v >= x then hi = min(hi, v) end
    end
    local function only(v) local t = {}; for _, q in ipairs(rows) do if axis(q) == v then t[#t + 1] = q end end; return t end
    local ms, gap = mix(only(lo), i + 1)
    if lo == hi then return ms, gap end
    local msB, gapB = mix(only(hi), i + 1)
    local f = (x - lo) / (hi - lo)
    return ms + f * (msB - ms), max(gap, gapB) + min(f, 1 - f) * abs(ms - msB)
  end
  r.delayMs, r.gap = mix(all, 1)
  return r
end

--- `heldSec`: how long the note before had been held; `outside`: either key is outside the profile's
--- (engine.js legatoConfidence).
local function legatoConfidence(r, size, heldSec, outside)
  local best, why = "high", ""
  local function rate(level, reason) if F.LEVEL[level] < F.LEVEL[best] then best, why = level, reason end end
  if outside then rate("low", "it or the note before is outside the keys measured") end
  rate(byLimits(r.spread + r.gap, MS), r.spread >= r.gap and string.format("takes of its transition differ by %d ms", round(r.spread))
    or string.format("the transitions measured either side of it differ, by up to %d ms", round(r.gap)))
  if size > r.widest then rate(size > 12 and "low" or "medium", "its interval is wider than those measured") end
  if heldSec < 0.25 then rate("medium", "it follows faster than in the test") end
  if r.once then rate("medium", "its transition was measured only once") end
  return best, why
end

--[[ `events`: { id, t, kind = "cc" | "program", chan, cc, value, shape = REAPER's CC shape }.
     Returns changes (by note id), moves (by keyswitch or event id), ccValues (CC11 events' new values,
     by id) and cc11, the CC11s to add: { t, chan, value, before = value to end a slope on, shape }. ]]
function F.plan(notes, events, profiles, fallback, opts)
  local o = {}
  for k, v in pairs(F.DEFAULTS) do o[k] = v end
  for k, v in pairs(opts or {}) do o[k] = v end

  local S = Switches(profiles)
  local function isKeyswitch(n) return S.keyswitchPitch[n.pitch] or n.pitch <= o.keyswitchMax end

  -- everything in time order; at the same time, switches first
  local timeline = {}
  for _, n in ipairs(notes) do timeline[#timeline + 1] = { t = n.t, note = n, first = isKeyswitch(n) and 0 or 1 } end
  for _, e in ipairs(events) do timeline[#timeline + 1] = { t = e.t, event = e, first = 0 } end
  table.sort(timeline, function(a, b)
    if abs(a.t - b.t) > 1e-9 then return a.t < b.t end
    return a.first < b.first
  end)

  local noneProfile
  for i, p in ipairs(profiles) do if S.conds[i].count == 0 and not p.program then noneProfile = p end end

  -- `on`: keyswitch keys held on, on[chan][key] = when; cc[chan][cc] = {value, t}; program[chan] = {value, t}
  local state = { on = {}, cc = {}, program = {} }
  local played, keyswitches = {}, {}
  local counts = { fixed = 0, noProfile = 0, outside = 0, moved = 0, velocity = 0, cc11 = 0, high = 0, medium = 0, low = 0, held = 0, deaf = 0, full = 0, connected = 0, squeezed = 0, unlearnt = 0, oneWay = 0 }

  local function choose(n)
    local best, bestScore, bestT
    for i, p in ipairs(profiles) do
      local c = S.conds[i]
      local score, latest = nil, -math.huge
      -- a Reaticulate articulation chosen by its program number
      local pr = state.program[n.chan]
      if c.reaticulate and pr and pr.value == c.reaticulate then score, latest = 100, pr.t end
      if not score and c.count > 0 then
        local okk = true
        for _, o in ipairs(c.notes) do
          local t = state.on[n.chan] and state.on[n.chan][S.key(o.pitch, o.vel)]
          if not t then okk = false; break end
          latest = max(latest, t)
        end
        for _, o in ipairs(c.ccs) do
          local v = state.cc[n.chan] and state.cc[n.chan][o.cc]
          if not (v and v.value == o.value) then okk = false; break end
          latest = max(latest, v.t)
        end
        for _, val in ipairs(c.programs) do
          if not (pr and pr.value == val) then okk = false; break end
          latest = max(latest, pr.t)
        end
        if c.channel and n.chan + 1 ~= c.channel then okk = false end
        if okk then score = c.count end
      end
      -- the most specific match wins; at a draw, the one chosen last
      if score and (not best or score > bestScore or (score == bestScore and latest > bestT)) then
        best, bestScore, bestT = p, score, latest
      end
    end
    return best
  end

  for _, item in ipairs(timeline) do
    local e, n = item.event, item.note
    if e then
      if e.kind == "cc" then
        state.cc[e.chan] = state.cc[e.chan] or {}
        state.cc[e.chan][e.cc] = { value = e.value, t = e.t }
      elseif e.kind == "program" then
        state.program[e.chan] = { value = e.value, t = e.t }
      end
    elseif isKeyswitch(n) then
      if S.keyswitchPitch[n.pitch] then
        local k = S.key(n.pitch, n.vel)
        -- a switch is for its own MIDI channel: another channel can be another instrument
        local on = state.on[n.chan] or {}
        state.on[n.chan] = on
        for other in pairs(on) do if not S.combinable(other, k) then on[other] = nil end end
        on[k] = n.t
      end
      keyswitches[#keyswitches + 1] = n
    else
      local chosen = choose(n) or noneProfile or fallback
      played[#played + 1] = { note = n, profile = chosen }
    end
  end

  -- notes sounding together can't each have their own CC11
  table.sort(played, function(a, b) return a.note.t < b.note.t end)
  for i, a in ipairs(played) do
    for j = i + 1, #played do
      local b = played[j]
      if b.note.t >= a.note.tEnd - 0.005 and b.note.t - a.note.t >= 0.03 then break end
      a.overlapped, b.overlapped = true, true
    end
  end

  -- `joins`: the note each is connected to, the last begun of those still held on its channel. Chords aren't.
  local line = {}
  for _, pl in ipairs(played) do
    local own = line[pl.note.chan] or {}
    line[pl.note.chan] = own
    own[#own + 1] = pl
  end
  for _, own in pairs(line) do
    for i, pl in ipairs(own) do
      local n = pl.note
      if not ((own[i - 1] and n.t - own[i - 1].note.t < 0.03) or (own[i + 1] and own[i + 1].note.t - n.t < 0.03)) then
        for j = i - 1, 1, -1 do
          local m = own[j].note
          if m.pitch ~= n.pitch and m.tEnd > n.t + 0.005 then pl.joins = own[j]; break end
        end
      end
    end
  end

  local changes = {}
  for _, pl in ipairs(played) do
    local n, p = pl.note, pl.profile
    local c = { id = n.id, newT = n.t, newTEnd = n.tEnd, newVel = n.vel, cc11 = nil, shiftMs = 0, profile = p and p.name }
    changes[n.id] = c
    if not p then
      counts.noProfile = counts.noProfile + 1
    else
      counts.fixed = counts.fixed + 1
      local cc1Profile = p.dynamics == "cc1"
      local level = cc1Profile and (n.cc1 or 100) or n.vel
      local at = F.profileAt(p, n.pitch, level)
      if at.outside then counts.outside = counts.outside + 1; c.outside = true end
      -- volume first: a new velocity has its own delay
      -- a connected note is late by its transition, and keeps its velocity: legato patches choose the
      -- transition's speed by it
      local joined = pl.joins and pl.joins.profile == p and F.legatoAt(p, pl.joins.note.pitch, n.pitch, n.vel) or nil
      -- a legato profile that heard no transition going this way: fixed as if alone, but not trusted as much
      local oneWay = pl.joins and pl.joins.profile == p and p.legato and not joined
      if joined then counts.connected = counts.connected + 1; c.connected = true
      elseif oneWay then counts.oneWay = counts.oneWay + 1
      elseif pl.joins and not p.legato and (p.name or ""):lower():find("legato") then counts.unlearnt = counts.unlearnt + 1 end
      local target = joined and "off" or o.volume
      if target == "auto" then target = cc1Profile and "cc11" or "velocity" end
      if target ~= "off" and abs(at.deviationDb) >= o.toleranceDb then
        if target == "cc11" then
          if not pl.overlapped then
            local response = F.expressionOf(p)
            if not response then c.cc11Change = round(-at.deviationDb / o.dbPerCC)
            elseif response.reacts then c.cc11Change, c.cc11Points = -at.deviationDb, response.points -- dB
            else counts.deaf = counts.deaf + 1 end
          end
        else
          local dbv = o.dbPerVelocity or p.dbPerVelocity or 0.25
          c.newVel = clamp(round(n.vel - at.deviationDb / dbv), 1, 127)
        end
      end
      if target == "cc11" and not pl.overlapped and not c.cc11Change then c.cc11Change = 0 end
      if o.timing then
        local delay = joined and joined.delayMs or cc1Profile and at.delayMs or F.profileAt(p, n.pitch, c.newVel).delayMs
        local shift = -(delay - o.targetMs) / 1000 * o.strength
        if abs(shift) >= 0.0005 then
          c.newT = n.t + shift
          if o.moveEnds then c.newTEnd = n.tEnd + shift end
          if c.newTEnd <= c.newT then c.newTEnd = c.newT + 0.001 end
          c.shiftMs = shift * 1000
        end
      end
      c.delayMs = at.delayMs
      local volume = c.newVel ~= n.vel or (c.cc11Change or 0) ~= 0
      if joined then c.confidence, c.why = legatoConfidence(joined, abs(n.pitch - pl.joins.note.pitch), n.t - pl.joins.note.t,
        at.outside or F.profileAt(p, pl.joins.note.pitch, level).outside)
      else c.confidence, c.why = F.confidence(p, n.pitch, level, volume) end
      if oneWay and c.confidence == "high" then c.confidence, c.why = "medium", "no transition in its direction was heard in the test" end
      if not cc1Profile and c.newVel ~= n.vel then
        local conf, why = F.confidence(p, n.pitch, c.newVel, volume)
        if F.LEVEL[conf] < F.LEVEL[c.confidence] then c.confidence, c.why = conf, why end
      end
      counts[c.confidence] = counts[c.confidence] + 1
    end
  end

  -- Notes not trusted enough are left alone. Notes that start together (on one channel) are fixed together or
  -- not at all, so a chord never comes apart.
  if o.minConfidence ~= "low" then
    local groups, open = {}, {}
    for _, pl in ipairs(played) do
      local c, n = changes[pl.note.id], pl.note
      if c.confidence then
        local g = open[n.chan]
        if not g or n.t - g.t >= 0.03 then g = { ok = true }; open[n.chan] = g; groups[#groups + 1] = g end
        g.t = n.t
        g[#g + 1] = { c = c, n = n }
        if F.LEVEL[c.confidence] < F.LEVEL[o.minConfidence] then g.ok = false end
      end
    end
    for _, g in ipairs(groups) do
      if not g.ok then
        for _, x in ipairs(g) do
          local c, n = x.c, x.n
          if c.shiftMs ~= 0 or c.newVel ~= n.vel or (c.cc11Change or 0) ~= 0 then
            c.held = true
            counts.held = counts.held + 1
            c.newT, c.newTEnd, c.newVel, c.shiftMs = n.t, n.tEnd, n.vel, 0
            if c.cc11Change then c.cc11Change = 0 end
          end
        end
      end
    end
  end
  for _, pl in ipairs(played) do
    local c = changes[pl.note.id]
    if c.shiftMs ~= 0 then counts.moved = counts.moved + 1 end
    if c.newVel ~= pl.note.vel then counts.velocity = counts.velocity + 1 end
  end

  -- Connections stay as written. A note that overlapped the one before still does, or the player would start it
  -- afresh; and with a legato profile, notes that were apart don't come to overlap. (engine.js plan)
  for _, own in pairs(line) do
    for i, pl in ipairs(own) do
      local n, c = pl.note, changes[pl.note.id]
      if pl.joins then
        local m, p = pl.joins.note, changes[pl.joins.note.id]
        local least = p.newT + min(n.t - m.t, 0.02)
        -- never past the note it carries on from; on other patches (a rolled chord) nothing is carried on
        if pl.profile and pl.profile.legato and c.newT < least - 1e-9 and not c.held then
          c.shiftMs = c.shiftMs + (least - c.newT) * 1000
          c.newT, c.newTEnd = least, max(o.moveEnds and n.tEnd + c.shiftMs / 1000 or n.tEnd, least + 0.001)
          counts.squeezed = counts.squeezed + 1
        end
        p.newTEnd = max(p.newTEnd, c.newT + min(m.tEnd - n.t, 0.05))
      elseif pl.profile and pl.profile.legato then
        for j = i - 1, max(1, i - 8), -1 do
          local q, d = own[j].note, changes[own[j].note.id]
          if q.tEnd <= n.t + 1e-9 and d.newTEnd > c.newT then
            d.newTEnd = max(d.newT + 0.001, c.newT)
            d.trimmed = true
          end
        end
      end
    end
  end

  -- a note moved under the end of the same key's last note: end that note there
  local lanes = {}
  for _, pl in ipairs(played) do
    local k = pl.note.chan * 128 + pl.note.pitch
    lanes[k] = lanes[k] or {}
    table.insert(lanes[k], { c = changes[pl.note.id], n = pl.note })
  end
  for _, lane in pairs(lanes) do
    table.sort(lane, function(a, b) return a.c.newT < b.c.newT end)
    for i = 1, #lane - 1 do
      local a, b = lane[i], lane[i + 1]
      -- notes that overlapped as written are left so
      local overlapped = a.n.t < b.n.tEnd - 1e-9 and b.n.t < a.n.tEnd - 1e-9
      if not overlapped and a.c.newTEnd > b.c.newT then
        a.c.newTEnd = max(a.c.newT + 0.001, b.c.newT)
        a.c.trimmed = true
      end
    end
  end

  -- Switches (keyswitches, program changes, the CCs the profiles use, bank select and CC32) move with the
  -- note they introduce, and always stay ahead of it. Any other CC moves only when it's exactly on a note.
  local switchCC = { [0] = true, [32] = true }
  for _, c in ipairs(S.conds) do for _, x in ipairs(c.ccs) do switchCC[x.cc] = true end end
  local moves, crossed = {}, 0
  local chans = {}
  for _, pl in ipairs(played) do
    chans[pl.note.chan] = chans[pl.note.chan] or {}
    table.insert(chans[pl.note.chan], { t = pl.note.t, newT = changes[pl.note.id].newT, tEnd = changes[pl.note.id].newTEnd, c = changes[pl.note.id] })
  end
  for chan, own in pairs(chans) do -- in time order, as `played` is
    -- the latest new start among the notes up to i, and the earliest from i on
    local latest, earliest = {}, {}
    for i, x in ipairs(own) do latest[i] = max(latest[i - 1] or -math.huge, x.newT) end
    for i = #own, 1, -1 do earliest[i] = min(earliest[i + 1] or math.huge, own[i].newT) end
    local function shiftAt(i)
      local dt, j = 0, i
      while own[j] and own[j].t - own[i].t < 1e-6 do dt = min(dt, own[j].newT - own[j].t); j = j + 1 end
      return dt
    end
    local list, curves = {}, {}
    for i, k in ipairs(keyswitches) do if k.chan == chan then list[#list + 1] = { e = k, n = i } end end
    for i, e in ipairs(events) do
      if e.chan == chan then
        list[#list + 1] = { e = e, n = #keyswitches + i }
        if e.kind == "cc" then curves[e.cc] = curves[e.cc] or {}; table.insert(curves[e.cc], e.t) end
      end
    end
    table.sort(list, function(a, b) if a.e.t ~= b.e.t then return a.e.t < b.e.t end return a.n < b.n end)
    local previous = -math.huge
    for _, item in ipairs(list) do
      local e = item.e
      local i = 1 -- the first note at or after it
      while own[i] and own[i].t < e.t - 1e-6 do i = i + 1 end
      local to = e.t
      if e.kind == "cc" and not switchCC[e.cc] then
        if own[i] and own[i].t - e.t < 1e-6 then
          to = e.t + shiftAt(i)
          -- never past its own curve
          for _, t in ipairs(curves[e.cc]) do if t < e.t - 1e-9 and t >= to - 1e-9 then to = e.t; break end end
        end
      else
        local before, after = latest[i - 1] or -math.huge, earliest[i] or math.huge
        if own[i] then
          local dt = shiftAt(i)
          if own[i].t - e.t <= max(o.lookbackSec, -dt) + 1e-9 then to = e.t + dt end
        end
        -- after the notes before it and the switches before it, but always ahead of the notes after it
        to = max(to, previous, before + 0.001)
        if to > after then
          to = after
          if before >= after then crossed = crossed + 1 end
        end
        previous = to
      end
      if abs(to - e.t) > 1e-9 then moves[e.id] = { t = to, tEnd = e.tEnd and e.tEnd + to - e.t } end
    end
  end

  -- CC11: each note's correction is added to the expression already in the part, and taken off again where
  -- the next note doesn't need it. With no CC11 in the part, notes sit at cc11Base. (engine.js plan)
  local ccValues, cc11 = {}, {}
  for chan, own in pairs(chans) do
    local any = false
    for _, x in ipairs(own) do if (x.c.cc11Change or 0) ~= 0 then any = true end end
    if any then
      local original, points = {}, {}
      for _, e in ipairs(events) do
        if e.kind == "cc" and e.cc == 11 and e.chan == chan then
          original[#original + 1] = e
          points[#points + 1] = { t = moves[e.id] and moves[e.id].t or e.t, value = e.value, shape = e.shape, id = e.id }
        end
      end
      local function byTime(a, b) return a.t < b.t end
      table.sort(original, byTime); table.sort(points, byTime)
      table.sort(own, function(a, b) return a.newT < b.newT end)
      local drawn = #points > 0
      local spans, d, base, curve = {}, drawn and 0 or nil, 0, nil
      local function put(t, newBase, newD, newCurve)
        local v, shape = curveAt(points, t, o.cc11Base)
        local before = shape and correctedCC(v, base, d or 0, curve) or nil
        base, d, curve = newBase, newD, newCurve
        spans[#spans + 1] = { t = t, base = base, d = d, curve = curve }
        local value = correctedCC(v, base, d, curve)
        for _, x in ipairs(points) do if abs(x.t - t) < 1e-6 then return value end end
        cc11[#cc11 + 1] = { t = t, chan = chan, value = value, before = before, shape = shape }
        return value
      end
      local last = -math.huge
      for _, x in ipairs(own) do
        local want = x.c.cc11Change
        last = max(last, x.tEnd)
        if not want then
          if (d or 0) ~= 0 then put(x.newT, 0, 0) end
        elseif not drawn or want ~= 0 or d ~= 0 then
          local at, points11 = curveAt(original, x.t, o.cc11Base), x.c.cc11Points
          x.c.cc11 = put(x.newT, at, want, points11)
          if points11 and x.c.cc11 == 127 and ccDb(points11, at) + want - ccDb(points11, 127) >= max(0.5, o.toleranceDb) then
            counts.full = counts.full + 1
          end
          counts.cc11 = counts.cc11 + 1
        end
      end
      if drawn and d ~= 0 then put(last + 0.5, 0, 0) end
      for _, x in ipairs(points) do
        local s
        for _, y in ipairs(spans) do if y.t > x.t + 1e-6 then break end s = y end
        if s and s.d ~= 0 then
          local v = correctedCC(x.value, s.base, s.d, s.curve)
          if v ~= x.value then ccValues[x.id] = v end
        end
      end
    end
  end

  local minT = math.huge
  for _, c in pairs(changes) do minT = min(minT, c.newT) end
  for _, m in pairs(moves) do minT = min(minT, m.t) end

  local warnings = {}
  if counts.noProfile > 0 then
    warnings[#warnings + 1] = counts.noProfile .. (counts.noProfile == 1 and " note has" or " notes have") ..
      " no profile for its articulation and was left alone. Choose one under When no switch says."
  end
  if counts.outside > 0 then
    warnings[#warnings + 1] = counts.outside .. (counts.outside == 1 and " note is" or " notes are") ..
      " outside the measured keys and used the nearest one."
  end
  if counts.squeezed > 0 then
    warnings[#warnings + 1] = counts.squeezed .. (counts.squeezed == 1 and " connected note follows" or " connected notes follow") ..
      " too fast to move the whole way without passing the note before, so " .. (counts.squeezed == 1 and "it is" or "they are") .. " still a little late."
  end
  if counts.unlearnt > 0 then
    warnings[#warnings + 1] = counts.unlearnt .. (counts.unlearnt == 1 and " connected note was" or " connected notes were") ..
      " moved as if played on its own: this legato profile has no transitions. Measure it again with Legato on."
  end
  if counts.oneWay > 0 then
    warnings[#warnings + 1] = counts.oneWay .. (counts.oneWay == 1 and " connected note goes" or " connected notes go") ..
      " up or down where the test heard no transitions that way, so " .. (counts.oneWay == 1 and "it was" or "they were") ..
      " placed as if played alone. Measure the patch again, and listen to " .. (counts.oneWay == 1 and "it." or "them.")
  end
  if counts.deaf > 0 then
    warnings[#warnings + 1] = counts.deaf .. (counts.deaf == 1 and " note was" or " notes were") ..
      " left as loud as before: the patch doesn't get louder or quieter with CC11. Choose Velocity, or map CC11 to volume in the player and measure it again."
  end
  if counts.full > 0 then
    warnings[#warnings + 1] = counts.full .. (counts.full == 1 and " note is" or " notes are") ..
      " still too quiet with CC11 at the top, 127. Lower the part's own CC11 to leave room, and turn the track up."
  end
  if crossed > 0 then
    warnings[#warnings + 1] = "In " .. crossed .. (crossed == 1 and " place" or " places") ..
      " a slow note now starts before the note ahead of it, across a change of articulation, so that note may play the wrong one. Lower the strength, or put the articulations on separate tracks."
  end
  return { changes = changes, moves = moves, ccValues = ccValues, cc11 = cc11, minT = minT, counts = counts, warnings = warnings, played = played }
end

return F

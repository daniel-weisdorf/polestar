'use strict';
// The ground trail steers its own pin (Polestar_GroundTrail/Steer.lua): put where the camera sees it, the pin's
// marker measures the view's turn and tilt while it is dragged about, where one left at the route's next stop is
// off the screen and leaves the tilt a guess. Real Nav, Bridges and renderer; the client's marker follows a frame late.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runAddon } = require('./helpers/lua');

const files = ['Core/Init.lua', 'Nav/Nav.xml', '../Polestar_GroundTrail/Looks.lua', 'Maps/RouteSparkle.lua',
	'../Polestar_GroundTrail/Math.lua', '../Polestar_GroundTrail/Terrain.lua', '../Polestar_GroundTrail/Steer.lua',
	'../Polestar_GroundTrail/Render.lua'];

// game: one user waypoint and one tracked thing. The marker shows a moved pin game.lag frames late.
const GAME = `
local N, nav, W, R, Trail = Polestar.Nav, stub.nav, stub.worldTrail, Polestar.WorldTrail.Render, Polestar.WorldTrail.Trail
game = { quest = 376, tracking = false, sets = 0, lag = 1, late = {} }
W.marker, W.engineClamp, W.pitch = true, "wowf", .35
C_Map.GetBestMapForUnit = function() return 9000 end
C_Map.CanSetUserWaypointOnMap = function() return true end
C_Map.SetUserWaypoint = function(p)
 local x, y = p.position:GetXY()
 W.pin = { uiMapID = p.uiMapID, position = CreateVector2D(x, y) }; game.sets = game.sets + 1
 local _, wx, wy = Polestar.Compat.MapToWorld(p.uiMapID, x * 100, y * 100)
 game.late[#game.late + 1] = { game.lag, wx, wy }
 stub.fire("USER_WAYPOINT_UPDATED")
end
C_Map.ClearUserWaypoint = function() W.pin = nil; game.tracking = false end
C_SuperTrack.SetSuperTrackedUserWaypoint = function(on) game.tracking = on and true or false; if on then game.quest = 0 end end
C_SuperTrack.IsSuperTrackingUserWaypoint = function() return game.tracking end
C_SuperTrack.GetSuperTrackedQuestID = function() return game.quest end
C_SuperTrack.SetSuperTrackedQuestID = function(q) game.quest = q; if q ~= 0 then game.tracking = false end end
Polestar.Compat.IsOnQuest = function(q) return q == 376 end
local function place(x, y) W.px, W.py = x, y; nav.place(x, y) end
local function frame()
 stub.advance(1/60)
 for i = #game.late, 1, -1 do local l = game.late[i]; l[1] = l[1] - 1; if l[1] <= 0 then W.markerAt = { l[2], l[3] }; for k = 1, i do table.remove(game.late, 1) end break end end
end
local function begin()
 place(0, 0)
 Polestar.Set("nav.worldTrail", true)
 local m, x, y = nav.mapPoint(600, 0); N.SetTarget(m, x, y, "Far")
 for i = 1, 150 do frame() end
end
-- The view turned, tilted and walked about for some seconds: the tilt's error, and how long the trail was a guess.
local function wander(seconds, look)
 local worst, sum, n, adrift, unpainted = 0, 0, 0, 0, 0
 for i = 1, seconds * 60 do
  local t = i / 60
  W.right, W.looking = look ~= "left", look ~= "left"
  W.left = look == "left"
  W.pitch = .42 + .28 * math.sin(t * .9)
  W.yaw = .9 * math.sin(t * .6)
  if look ~= "left" then W.facing = W.yaw; nav.facing = W.yaw end
  W.speed = 7; place(W.px + 7 / 60, 0)
  frame()
  local s = R.CameraState()
  local out = math.deg(math.abs((s.pitch or 0) - W.pitch))
  worst, sum, n = math.max(worst, out), sum + out, n + 1
  if s.adrift then adrift = adrift + 1 end
  if R.GroundFrame().used == 0 then unpainted = unpainted + 1 end
 end
 return { mean = sum / n, worst = worst, adrift = adrift / n, unpainted = unpainted / n }
end
`;

function run(script) {
	const [out] = runAddon({
		stubs: ['stub_nav.lua', 'stub_world_trail.lua'], addons: [{ name: 'Polestar', files }], login: true,
		script: `${GAME}${script}`,
	}).emitted;
	return out;
}

for (const look of ['right', 'left']) {
	test(`the steered pin measures the tilt through a ${look}-button drag on the walk; the pin at the stop does not`, () => {
		const go = (off) => run(`Trail.Steer.off = ${off}
begin(); local r = wander(20, "${look}")
r.sets, r.errors, r.owned = game.sets, #Polestar.Errors(), N.bridges.OwnsPin()
emit(r)`);
		const on = go(false);
		const before = go(true);
		if (process.env.SHOW) console.log(look, { on, before });
		assert.equal(on.errors, 0);
		assert.equal(on.owned, true);
		assert.ok(on.mean < 0.5, `mean ${on.mean}`);
		assert.ok(on.worst < 4, `worst ${on.worst}`);
		assert.equal(on.adrift, 0, 'the trail is never the short guess');
		assert.ok(before.mean > 4 * on.mean, `left at the stop: ${before.mean}`);
	});
}

test('a marker still showing the pin\'s last place for some frames never swings the view', () => {
	const out = run(`game.lag = 5
begin(); local r = wander(12, "right"); r.refused = Trail.Steer.State().refused; emit(r)`);
	if (process.env.SHOW) console.log('late marker', out);
	assert.ok(out.worst < 6, `worst ${out.worst}`);
	assert.equal(out.adrift, 0);
});

for (const [yaw, pitch] of [[2.6, 0.7], [-1.7, 0.3], [3.1, 0.5], [1.2, 1.0]]) {
	test(`a view swung away in one stroke is found again within two seconds (${yaw}, ${pitch})`, () => {
		const out = run(`begin()
W.left = true; W.yaw, W.pitch = ${yaw}, ${pitch}
local at, last
for i = 1, 180 do frame(); local s = R.CameraState()
 local ok = math.abs(s.pitch - W.pitch) < .02 and not s.adrift
 if ok then at = at or i / 60 else at = nil end end
emit({ at = at or -1 })`);
		if (process.env.SHOW) console.log('swing', yaw, pitch, out);
		assert.ok(out.at >= 0 && out.at < 2, `found after ${out.at}`);
	});
}

test('a view kept steeply down holds the pin close by, and the camera with it', () => {
	const out = run(`begin(); W.left = true; for i = 1, 60 do W.pitch = .35 + i / 60 * .95; frame() end
local worst, adrift = 0, 0
for i = 1, 300 do W.speed = 7; place(W.px + 7 / 60, 0); frame(); local s = R.CameraState()
 worst = math.max(worst, math.abs(s.pitch - W.pitch)); if s.adrift then adrift = adrift + 1 end end
emit({ worst = math.deg(worst), adrift = adrift })`);
	if (process.env.SHOW) console.log('steep', out);
	assert.ok(out.worst < 2, `worst ${out.worst}`);
	assert.equal(out.adrift, 0);
});

test('the steered pin stays Polestar\'s: a refresh leaves it, and turning the trail off takes it away and tracks the quest again', () => {
	const out = run(`begin(); wander(2, "right")
local sets = game.sets
N.bridges:Refresh(); local kept = game.sets == sets and N.bridges.OwnsPin()
local rec = Polestar.CharState().trailPin
local recorded = rec and W.pin and math.abs(rec[2] - W.pin.position.x) < 1e-6
Polestar.Set("nav.worldTrail", false)
emit({ kept = kept, recorded = recorded and true or false, gone = W.pin == nil, quest = game.quest, override = N.GetTarget().label })`);
	assert.deepEqual(out, { kept: true, recorded: true, gone: true, quest: 376, override: 'Far' });
});

test('a pin the player puts over the steered one is left alone', () => {
	const out = run(`begin(); wander(1, "right")
local theirs = { uiMapID = 9000, position = CreateVector2D(.2, .3) }
W.pin = theirs; stub.fire("USER_WAYPOINT_UPDATED")
for i = 1, 120 do frame() end
N.bridges:Refresh()
emit({ kept = W.pin == theirs, active = Trail.Steer.Active() })`);
	assert.deepEqual(out, { kept: true, active: false });
});

test('the player\'s own waypoint setting and the game\'s marker keep the pin where the route leads', () => {
	const out = run(`Polestar.Set("nav.blizzardWaypoint", true); begin()
local own = Trail.Steer.Active()
local ownWhy = Polestar.WorldTrail.Render.ProbeLine():match('pin not steered %((.-)%);')
Polestar.Set("nav.blizzardWaypoint", false); Polestar.Set("nav.gameMarker", true)
for i = 1, 60 do frame() end
local _, x, y = nav.mapPoint(600, 0)
emit({ own = own, ownWhy = ownWhy, marker = Trail.Steer.Active(), markerWhy = select(2, Trail.Steer.Active()), atStop = math.abs(W.pin.position.x * 100 - x) + math.abs(W.pin.position.y * 100 - y) < .01 })`);
	assert.deepEqual(out, { own: false, ownWhy: '"Blizzard waypoint" is on', marker: false,
		markerWhy: '"Show the way with the game\'s marker" is on', atStop: true });
});

test('while the marker still shows a moved pin where it was, the camera is read from there and does not jump', () => {
	const out = run(`begin()
local S = Trail.Steer; S.Reset()
local st, w, h = { pitch = .35, yaw = 0 }, 1600, 900
local f, worst, last, hops = Trail.Focal(90, h), 0, nil, S.State().hops
local xs, stale, sx, sy = 0, 0, nil, nil
for i = 1, 600 do
 xs = xs + 7 / 60 -- running at the pin, which is moved on again and again
 local p = S.State(); local x, y
 if p.x and (p.x ~= sx or p.y ~= sy) and stale == 0 then stale = sx and 3 or 0; if not sx then sx, sy = p.x, p.y end end
 if stale > 0 then stale = stale - 1; if stale == 0 then sx, sy = p.x, p.y end end
 local tilt = .35 + .15 * math.sin(i / 9)
 local cam = Trail.Camera(0, tilt, 15, f, w, h, Trail.PivotHeight())
 if sx then x, y = Trail.Project(cam, sx - (W.px + xs), sy - W.py, 0) end
 local _, pitch = S.Read(st, 0, W.px + xs, W.py, x, y, nil, 15, f, w, h, 0, 0, false, i / 60, 1 / 60)
 if i > 30 then worst = math.max(worst, math.abs((_ and pitch or 9) - tilt)) end
end
local moved = S.State().hops - hops
S.Reset()
emit({ worst = math.deg(worst), moved = moved })`);
	assert.ok(out.moved >= 3, `moved ${out.moved} times`);
	assert.ok(out.worst < 0.1, `off by ${out.worst} degrees`);
});

test('a marker shaking sideways does not shake the far end of the trail', () => {
	const out = run(`begin()
local S = Trail.Steer; S.Reset()
local st, w, h = { pitch = .35, yaw = 0 }, 1600, 900
local f, lo, hi, plo, phi = Trail.Focal(90, h), 9, -9, 9, -9
for i = 1, 240 do
 local p = S.State(); local x, y
 local cam = Trail.Camera(0, .35, 15, f, w, h, Trail.PivotHeight())
 if p.x then x, y = Trail.Project(cam, p.x - W.px, p.y - W.py, 0); x = x + (i % 2 == 0 and 5 or -5) end
 local yaw, pitch = S.Read(st, 0, W.px, W.py, x, y, nil, 15, f, w, h, 0, 0, false, i / 60, 1 / 60)
 if i > 60 then lo, hi, plo, phi = math.min(lo, yaw), math.max(hi, yaw), math.min(plo, pitch), math.max(phi, pitch) end
end
S.Reset()
emit({ yaw = (hi - lo) * f, pitch = (phi - plo) * f })`);
	assert.ok(out.yaw < 3 && out.pitch < 1, JSON.stringify(out));
});

test('trail record watches any play while the pin is steered', () => {
	const out = run(`begin()
local R = Polestar.WorldTrail.Render
local began = R.Record()
for i = 1, 60 * 42 do frame() end
local rec = Polestar.DB().trailRecording
emit({ began = began, over = not R.Recording(), n = #rec.samples, width = #rec.samples[9], fields = select(2, rec.fields:gsub(',', ',')) + 1 })`);
	assert.ok(out.began && out.over && out.n > 1000, JSON.stringify(out));
	assert.equal(out.width, out.fields);
});

test('a pin the game leaves at the height the feet had is read there once its distance shows it', () => {
	const out = run(`begin()
local S = Trail.Steer; S.Reset()
local function read(feet, z, d) -- a level pin or one left behind, the camera untouched
 local st, w, h = { pitch = .35, yaw = 0 }, 1600, 900
 local f = Trail.Focal(90, h)
 local cam = Trail.Camera(0, .35, 15, f, w, h, Trail.PivotHeight())
 local got
 for i = 1, 40 do
  local p = S.State(); local x, y
  if p.x then x, y = Trail.Project(cam, p.x - W.px, p.y - W.py, i > 10 and z or 0) end
  local flat = p.x and math.sqrt((p.x - W.px) ^ 2 + (p.y - W.py) ^ 2)
  local _, pitch = S.Read(st, 0, W.px, W.py, x, y, flat and (i > 10 and d(flat) or flat), 15, f, w, h, i > 10 and feet or 0, 0, false, i / 60, 1 / 60)
  if i == 25 then got = pitch end
 end
 S.Reset()
 return math.deg(math.abs((got or 9) - .35))
end
emit({ level = read(4, 0, function(d) return d end), left = read(4, -4, function(d) return math.sqrt(d * d + 16) end) })`);
	if (process.env.SHOW) console.log('climb', out);
	assert.ok(out.level < 0.2 && out.left < 0.2, JSON.stringify(out));
});

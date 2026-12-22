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
	// (Taken for the new place's, a marker still at the old one reads 84 degrees off. How far the camera is is
	// measured, too, and never quite right while the view tilts this fast.)
	assert.ok(out.worst < 0.5, `off by ${out.worst} degrees`);
});

// Reported from play (Stonetalon, a climb of 36 degrees): the trail rises into the air on the way up. The game's distance
// is a paint old and the place given in tenths: held against each other they told of a pin left behind down the hill.
test('up a hill the pin is level with the feet still, by a distance a paint old', () => {
	const out = run(`begin()
local S = Trail.Steer; S.Reset(); Trail.pinLeft = nil
local st, w, h = { pitch = .4, yaw = 0 }, 1600, 900
local f, cam = Trail.Focal(90, h), {}
local x, lx, worst, left = 0, 0, 0, 0
for i = 1, 600 do
 lx, x = x, x + 5.7 / 60
 local p = S.State(); local mx, my, d
 if p.x then mx, my = Trail.Project(Trail.Camera(0, .4, 25, f, w, h, Trail.PivotHeight(), cam), p.x - lx, p.y, 0); d = math.sqrt((p.x - lx) ^ 2 + p.y ^ 2) end
 local yaw, pitch, _, _, _, boom = S.Read(st, 0, math.floor(x * 10 + .5) / 10, 0, mx, my, d, 24, f, w, h, 40 + x * .73, 0, false, i / 60, 1 / 60)
 if S.State().frozen then left = left + 1 end
 if i > 60 then
  local _, dy = Trail.Project(Trail.Camera(yaw or 0, pitch or 0, boom or 24, f, w, h, Trail.PivotHeight(), cam), 5, 0, 3.6)
  local _, ty = Trail.Project(Trail.Camera(0, .4, 25, f, w, h, Trail.PivotHeight(), cam), 5, 0, 3.6)
  worst = math.max(worst, math.abs((dy or 9999) - ty))
 end
end
S.Reset(); Trail.pinLeft = nil
emit({ worst = worst, left = left })`);
	if (process.env.SHOW) console.log('climb', out);
	assert.equal(out.left, 0, 'never taken for left behind');
	assert.ok(out.worst < 6, `${out.worst} px off the ground`);
});

// Reported from play (a hill in the Barrens behind the character): the client keeps the camera 6 yards off and says
// 30 all the while. Taken for 30, a low view read as one looking steeply down, and the trail hung at the shoulders.
test('a camera that a hill behind the character brings in is measured, not taken to be where the client says', () => {
	const out = run(`begin()
local S = Trail.Steer; S.Reset()
local st, w, h = { pitch = .3, yaw = 0 }, 1600, 900
local f, sx, sy, stale = Trail.Focal(90, h), nil, nil, 0
local seen, cam = { free = 0, held = 0, back = 0 }, {}
local n = 0
local far = 30
for i = 1, 900 do
 far = far + ((i > 300 and i <= 600 and 6.4 or 30) - far) * .25
 local p = S.State(); local x, y
 if p.x and (p.x ~= sx or p.y ~= sy) and stale == 0 then stale = sx and 3 or 0; if not sx then sx, sy = p.x, p.y end end
 if stale > 0 then stale = stale - 1; if stale == 0 then sx, sy = p.x, p.y end end
 if sx then x, y = Trail.Project(Trail.Camera(0, .3, far, f, w, h, Trail.PivotHeight(), cam), sx - W.px, sy - W.py, 0) end
 local yaw, pitch, _, _, _, boom = S.Read(st, 0, W.px, W.py, x, y, nil, 30, f, w, h, 0, 0, false, i / 60, 1 / 60)
 -- The ground three yards ahead of the character: drawn how far from where it is seen.
 local _, dy = Trail.Project(Trail.Camera(yaw or 0, pitch or 0, boom or 30, f, w, h, Trail.PivotHeight(), cam), 3, 0, 0)
 local _, ty = Trail.Project(Trail.Camera(0, .3, far, f, w, h, Trail.PivotHeight(), cam), 3, 0, 0)
 local part = i > 100 and i <= 300 and "free" or i > 360 and i <= 600 and "held" or i > 660 and "back"
 if part then seen[part] = math.max(seen[part], math.abs((dy or 9999) - ty)) end
end
S.Reset()
emit(seen)`);
	if (process.env.SHOW) console.log('brought in', out);
	assert.ok(out.free < 3, `with nothing behind it: ${out.free} px`);
	assert.ok(out.held < 8, `held in: ${out.held} px`);
	assert.ok(out.back < 8, `let out again: ${out.back} px`);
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

// Recorded on 1.60.1: the client gives the player's place to a tenth of a yard, the distance to the pin whole.
test('running, a place given to a tenth of a yard moves neither the tilt nor the trail in steps', () => {
	const out = run(`begin()
local S = Trail.Steer; S.Reset()
local st, w, h = { pitch = .6, yaw = 0 }, 1600, 900
local f = Trail.Focal(90, h)
local cam, seen = {}, {}
local x, y, lx, ly, d = 0, 0, 0, 0, nil
local worst, off, last, before = 0, 0, nil, nil
local function tenth(v) return math.floor(v * 10 + .5) / 10 end
for i = 1, 300 do
 lx, ly = x, y
 x, y = x + 7 / 75 * .8, y + 7 / 75 * .6
 local p = S.State(); local mx, my
 if p.x then -- the marker and the distance are a paint behind the place
  mx, my = Trail.Project(Trail.Camera(0, .6, 24, f, w, h, Trail.PivotHeight(), cam), p.x - lx, p.y - ly, 0)
  d = math.sqrt((p.x - lx) ^ 2 + (p.y - ly) ^ 2)
 end
 local px, py = tenth(x), tenth(y)
 if S.Place then px, py = S.Place(0, px, py, d, 7, i / 75, 1 / 75) end
 local yaw, pitch = S.Read(st, 0, px, py, mx, my, d, 24, f, w, h, 0, 0, true, i / 75, 1 / 75)
 if i > 75 then
  -- A place on the ground ten yards on, from paint to paint against how the view really moves past it.
  local gx, gy = x + 10, y
  local _, sy = Trail.Project(Trail.Camera(yaw, pitch, 24, f, w, h, Trail.PivotHeight(), cam), gx - px, gy - py, 0)
  local _, ty = Trail.Project(Trail.Camera(0, .6, 24, f, w, h, Trail.PivotHeight(), cam), gx - x, gy - y, 0)
  local e = sy - ty
  if last then worst = worst + (e - last) ^ 2; before = (before or 0) + 1 end
  last = e
  off = math.max(off, math.abs(px - x), math.abs(py - y))
 end
end
S.Reset()
emit({ shake = math.sqrt(worst / before), off = off })`);
	if (process.env.SHOW) console.log('rounded', out);
	assert.ok(out.shake < 0.6, `shakes ${out.shake} px from paint to paint`);
	assert.ok(out.off < 0.08, `${out.off} yd off its place`);
});

// Recorded on 1.60.1: the view spun round, a pin 7 yd off came beside the character, and in a fifth of a second the
// tilt read from it ran from 33 degrees to under the ground; the trail flew up until the next pin was believed.
test('a pin come beside the character does not run away with the tilt', () => {
	const out = run(`begin()
-- seconds, facing, marker x, y, distance, the player's place from the pin's
local seen = {
  {0.000,3.4113,976.2,724.8,8.488,6.665,5.149}, {0.012,3.3288,948.6,716.6,8.401,6.565,5.049}, {0.025,3.2464,923.9,707.9,8.323,6.465,5.049},
  {0.037,3.1835,899.7,697.4,8.242,6.465,5.049}, {0.050,3.1325,881.7,688.6,8.171,6.365,5.049}, {0.062,3.1050,867.3,679.7,8.097,6.265,5.049},
  {0.075,3.0854,859.5,673.8,8.032,6.165,5.049}, {0.087,3.0854,853.8,669.2,7.964,6.065,5.049}, {0.100,3.0854,853.4,666.8,7.902,5.965,5.049},
  {0.112,3.0814,852.8,665.0,7.836,5.865,5.049}, {0.125,3.0736,851.3,662.8,7.775,5.765,5.049}, {0.137,3.0618,848.9,658.8,7.710,5.765,5.049},
  {0.150,3.0500,845.5,654.6,7.651,5.665,5.049}, {0.162,3.0265,842.1,650.2,7.589,5.565,5.049}, {0.175,3.0029,836.0,644.5,7.532,5.465,5.149},
  {0.187,2.9676,830.0,638.2,7.473,5.365,5.149}, {0.200,2.9322,821.5,630.5,7.420,5.265,5.149}, {0.212,2.8890,813.1,622.5,7.367,5.165,5.149},
  {0.225,2.8458,803.4,614.1,7.320,5.065,5.149}, {0.237,2.7987,794.1,605.2,7.274,5.065,5.249}, {0.250,2.7476,784.4,595.8,7.235,4.965,5.249},
  {0.262,2.7005,774.5,585.4,7.198,4.865,5.249}, {0.275,2.6534,765.9,575.8,7.169,4.765,5.349}, {0.287,2.6181,757.7,565.2,7.142,4.665,5.349},
  {0.300,2.5866,751.9,557.1,7.122,4.665,5.349}, {0.312,2.5631,746.8,549.1,7.105,4.565,5.449}, {0.325,2.5395,743.0,542.8,7.092,4.465,5.449},
  {0.337,2.5199,739.3,536.1,7.082,4.465,5.549}, {0.350,2.5042,736.4,530.5,7.075,4.365,5.549}, {0.362,2.4845,733.9,525.2,7.071,4.265,5.649},
  {0.375,2.4610,731.0,519.1,7.070,4.165,5.649}, {0.387,2.4413,728.2,512.5,7.071,4.165,5.749}, {0.400,2.4217,725.9,506.6,7.075,4.065,5.749},
  {0.412,2.4021,723.6,500.4,7.083,3.965,5.849}
}
local S = Trail.Steer; S.Reset()
local w, h, f = 2133.33, 1200, Trail.Focal(90, 1200)
local st = { pitch = .62, yaw = seen[1][2] }
local put, lo, hi, last = N.bridges.SteerPin, 9, -9, nil
S.Read(st, 0, 0, 0, nil, nil, nil, 23.94, f, w, h, nil, seen[1][2], true, 0, 1 / 80) -- a pin is put,
N.bridges.SteerPin = function() return false end -- and left where it is
local at = S.State()
local function read(q, now)
 local _, pitch = S.Read(st, 0, at.x + q[6], at.y + q[7], q[3], q[4], q[5], 23.94, f, w, h, nil, q[2], true, now, 1 / 80)
 return pitch
end
for i = 1, 60 do read(seen[1], i / 80) end
for i = 1, #seen do
 last = read(seen[i], 60 / 80 + .0125 + seen[i][1])
 if last then lo, hi = math.min(lo, last), math.max(hi, last) end
end
N.bridges.SteerPin = put
S.Reset()
emit({ lo = math.deg(lo), hi = math.deg(hi), last = math.deg(last or -9) })`);
	if (process.env.SHOW) console.log('beside', out);
	// The next pin, two paints on, read 26 degrees.
	assert.ok(out.lo > 20 && out.hi < 40, JSON.stringify(out));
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

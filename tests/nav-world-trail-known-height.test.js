'use strict';
// The ground trail's tilt from a waypoint whose height the route itself carries (the 3D walking maps' points):
// one marker can't tell the camera's tilt from its own height, so a height guessed as level read a wrong tilt
// and stood the trail in the air or under the ground, more so each time the view was tilted on the move. Here the
// game's distance counts the height, as the client's does, and the view tilts in the ways a player's can.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runAddon } = require('./helpers/lua');

const files = [
	'Core/Init.lua',
	'Nav/WorldTrail.lua',
	'../Polestar_GroundTrail/Looks.lua',
	'Maps/RouteSparkle.lua',
	'../Polestar_GroundTrail/Math.lua',
	'../Polestar_GroundTrail/Terrain.lua',
	'../Polestar_GroundTrail/Render.lua',
];

// A run of ten seconds toward a pin 150 yards off, the view swaying up and down all the way. Returns how far (yd)
// the ground 25 yards ahead is drawn from where it is: the mean, and the worst.
//   rise: how much higher the ground at the pin is; told: what the route says that is (unset: the truth);
//   cursor: what a drag reports ("live": its travel, "zero": 0 all through); drag: a drag tilts the view
//   (false: the client does by itself); flat: the game's distance leaves height out; high: the marker first stands
//   where the route says, for the game to be seen counting height in its distance.
function sway({ rise, told = rise, cursor = 'live', drag = true, noHeights = false, flat = false, high = false }) {
	const [out] = runAddon({
		stubs: ['stub_world_trail.lua'],
		addons: [{ name: 'Polestar', files }],
		script: `
local W = stub.worldTrail
W.install()
local function hill(x, rise) local u = math.max(0, math.min(1, x / 150)); return 50 + rise * u * u * (3 - 2 * u) end
local function H(x) return hill(x, ${rise}) end
local pts = {}
for x = 0, 150, 3 do pts[#pts + 1] = { 0, x, 0, ${noHeights ? 'nil' : `hill(x, ${told})`} } end
W.route = { legs = { { kind = "walk", current = true, pts = pts } } }
C_Navigation.GetDistance = function() return math.sqrt((150 - W.px) ^ 2 + W.py ^ 2 + ${flat ? 0 : 'W.markerZ ^ 2'}) end
W.markerAt, W.pin, W.marker = { 150, 0 }, { uiMapID = 1, position = { x = 0.5, y = 0.875 } }, true
W.engineClamp = "wowf"
Polestar.Nav.walk = { Floor = function(_, x) return H(x) end }
stub.login()
Polestar.Set("nav.worldTrail", true)
local R, T = Polestar.WorldTrail.Render, Polestar.WorldTrail.Trail
W.px, W.py, W.yaw, W.facing, W.pitch, W.zoom = 2, 0, 0, 0, 0.25, 15
W.markerZ, W.cursor = H(150) - H(2), { 0, 0 }
${high ? `W.markerZ = ${told}` : ''}
stub.advance(2.1); stub.advance(0.05)
W.markerZ = H(150) - H(2); stub.advance(1)
W.speed, W.looking = 7, ${drag}
local dt, sum, n, worst, scratch = 1 / 60, 0, 0, 0, {}
local w, h = UIParent:GetWidth(), UIParent:GetHeight()
for i = 1, 600 do
	local pitch = 0.25 + 0.13 * math.sin(i * dt * 2.2)
	W.cursor = { 0, ${drag && cursor === 'live' ? '(pitch - W.pitch) / -0.004' : '0'} }
	W.pitch, W.px = pitch, W.px + 7 * dt
	W.markerZ = H(150) - H(W.px)
	stub.advance(dt)
	local s = R.CameraState()
	if s.cam and s.yaw and i > 30 then
		-- where the painter puts the ground 25 yd ahead on the screen, read back through the true camera
		local z = H(W.px + 25) - H(W.px)
		local _, sy = T.Project(s.cam, 25, 0, z)
		local cam = T.Camera(W.yaw, W.pitch, W.zoom, T.Focal(90, h), w, h, nil, scratch)
		local e = math.abs(T.HeightAt(cam, 25, 0, sy) - z)
		sum, n, worst = sum + e, n + 1, math.max(worst, e)
	end
end
emit({ mean = sum / math.max(n, 1), worst = worst, n = n, errors = #Polestar.Errors() })`,
	}).emitted;
	assert.equal(out.errors, 0);
	assert.ok(out.n > 500, `the trail was drawn: ${out.n} paints`);
	return out;
}

const WAYS = {
	'a drag whose travel is told': {},
	'a drag the client tells of as 0': { cursor: 'zero' },
	'no drag (the client\'s own tilt)': { drag: false },
};

for (const [how, way] of Object.entries(WAYS)) {
	test(`the trail keeps to the ground as the view tilts on the run, the route's end up, down or level: ${how}`, () => {
		for (const rise of [15, -15, 0]) {
			const { worst } = sway({ rise, ...way });
			assert.ok(worst < 0.5, `rise ${rise}: ${worst.toFixed(2)} yd off the ground`);
		}
	});
}

test('a route with no heights on level ground: a drag told of as 0 is not taken for a view held still', () => {
	const { worst } = sway({ rise: 0, cursor: 'zero', noHeights: true });
	assert.ok(worst < 0.5, `${worst.toFixed(2)} yd off the ground`);
});

test('a game whose distance leaves height out: the route\'s height is still gone by', () => {
	for (const rise of [15, -15, -40]) {
		const { worst } = sway({ rise, cursor: 'zero', flat: true });
		assert.ok(worst < 0.5, `rise ${rise}: ${worst.toFixed(2)} yd off the ground`);
	}
});

test('a route\'s height the game\'s own distance speaks against is left', () => {
	// Told 30 yards up, with the pin's marker standing level.
	const told = sway({ rise: 0, told: 30, high: true }), untold = sway({ rise: 0, noHeights: true });
	assert.ok(Math.abs(told.mean - untold.mean) < 0.1, `mean ${told.mean.toFixed(2)} yd, ${untold.mean.toFixed(2)} yd with none told`);
});

'use strict';
// A walk split where its path passes a place on the way (a town's entrance): the stop carries the path's height
// there, as the path's own points do, so the ground trail can read the view's tilt from a marker standing at it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runAddon } = require('./helpers/lua');

test('a split walk\'s stop has the height of the path where it lies', () => {
	const [legs] = runAddon({
		stubs: ['stub_nav.lua'],
		before: `asked = {}
PolestarNavChokepoints = { [0] = { { wx = 0, wy = -350, r = 15, kind = "building", name = "Testshire" } } }
Polestar_NavEngine = {
 Find = function(map, from, to, callback) asked[#asked + 1] = callback; return {} end,
 Cancel = function() end, Busy = function() return false end, Available = function() return true end,
}`,
		addons: [{ name: 'Polestar', files: ['Core/Init.lua', 'Nav/Nav.xml'] }],
		login: true,
		script: `
local N, nav = Polestar.Nav, stub.nav
nav.place(0, 0)
local m, x, y = nav.mapPoint(0, -600)
N.SetTarget(m, x, y, "Target"); N.Sample()
asked[#asked]({ { x = 0, y = 0, z = 90 }, { x = 0, y = -300, z = 60 }, { x = 0, y = -400, z = 20 }, { x = 0, y = -600, z = 10 } })
N.walk.Split()
local out = {}
for i, l in ipairs(N.GetRouteGeometry().legs) do
	local p = l.pts[#l.pts]
	out[i] = { y = p[3], z = p[4] or false }
end
emit(out)`,
	}).emitted;
	assert.equal(legs.length, 2, JSON.stringify(legs));
	assert.ok(Math.abs(legs[0].y + 350) < 0.5, JSON.stringify(legs));
	assert.ok(Math.abs(legs[0].z - 40) < 0.5, `the stop: ${legs[0].z}`);
	assert.equal(legs[1].z, 10);
});

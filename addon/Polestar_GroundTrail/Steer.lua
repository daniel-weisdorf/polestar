-- The ground trail's own pin, steered. The camera's turn and tilt are read from where the game shows a map pin
-- (Render.lua, fromMarker); a pin left at the route's next stop is above the top of the screen in an ordinary view,
-- and from the first drag after that the tilt is a guess. While the pin is one Polestar set for the trail alone
-- (Bridges.CanSteer), it is put where the camera sees it instead, and moved on before it leaves the view: the
-- camera is measured on nearly every paint, and one lost is found again within moments.
--
-- Measured on wowf 1.60.1 (build 71542), seven pins 15 to 200 yd ahead on a slope: the game shows a map pin level
-- with the character's feet, not on the ground at its place. Taken as level one camera explains all seven to
-- 0.08 px; taken as on the ground it is 17 px out. So no ground height is needed here at all.
--
-- On Trail, not NS: Render's painter is near Lua's limit of upvalues, and has Trail already.
local ns = Polestar
local Trail = ns.WorldTrail.Trail
local Steer = {}
Trail.Steer = Steer

local REACHES = { 5, 7, 9, 12, 16, 20, 26, 34, 45, 60, 80, 110, 150, 200 } -- yards ahead a pin may be put
local SEEK = { 14, 45, 110 } -- ... and while the camera is being looked for: at each of these in turn, all the way
local ROUND = { 0, 1, -1, 2, -2, 3 } -- round, a sixth of a turn at a time, from where the character faces
local SHARE = 0.62           -- how far up the screen a pin is best put
local HOP = 0.25             -- seconds between two moves of the pin, at the least
local SEEK_HOP, SEEK_FAST = 0.1, 36 -- ... while looking: this often, for so many tries, then once a second
local SETTLE = 0.03          -- seconds until a moved pin's marker is read (it follows within a frame)
local COAST = 0.3            -- seconds the camera is carried on for with nothing measuring it, before it counts as lost
local SWING_YAW, SWING_PITCH = 0.12, 0.10 -- radians: a sudden swing larger than this is not believed at once
local DOUBT = 0.25           -- seconds it has to last to be believed

local abs, cos, sin, sqrt, floor, min, max, pi = math.abs, math.cos, math.sin, math.sqrt, math.floor, math.min, math.max, math.pi

local pin                    -- { c, x, y, at, feet }: where the pin is, when it was put there, the feet's height then
local yaw, pitch, readYaw, readPitch
local turning, tilting = 0, 0
local blind, doubt, tries = 0, 0, 0
local lastFacing
local cam = {}
local stats = { hops = 0, refused = 0, lost = 0, reads = 0 }

local function turn(a)
	a = a % (2 * pi)
	return a > pi and a - 2 * pi or a
end

local function bridges() return ns.Nav and ns.Nav.bridges end

-- Whether the pin may be steered; false, and why not.
function Steer.Active()
	local B = bridges()
	if Steer.off or not (B and B.CanSteer) then return false, "off" end
	return B.CanSteer()
end

function Steer.Reset()
	pin, yaw, pitch, readYaw, readPitch, lastFacing = nil, nil, nil, nil, nil, nil
	turning, tilting, blind, doubt, tries = 0, 0, 0, 0, 0
end

-- What Render.Probe tells of it.
function Steer.State()
	local active, why = Steer.Active()
	return { active = active, why = why, hops = stats.hops, refused = stats.refused, lost = stats.lost, reads = stats.reads,
		blind = blind, frozen = Trail.pinLeft, x = pin and pin.x, y = pin and pin.y }
end

local function put(c, x, y, feet, now)
	local C, B = ns.Compat, bridges()
	local map = C_Map and C_Map.GetBestMapForUnit and C_Map.GetBestMapForUnit("player")
	if issecretvalue and issecretvalue(map) then return false end
	if not (map and C and C.WorldToMap and C.MapToWorld) then return false end
	local mx, my = C.WorldToMap(c, x, y, map)
	if not mx or mx < 0.1 or mx > 99.9 or my < 0.1 or my > 99.9 then return false end
	if not B.SteerPin(map, mx / 100, my / 100) then return false end
	-- Where the game has it: the place it was given comes back rounded.
	local m, a, b = B.UserWaypoint()
	local mc, wx, wy
	if m then mc, wx, wy = C.MapToWorld(m, a * 100, b * 100) end
	if mc ~= c or not wy then return false end
	pin = pin or {}
	pin.c, pin.x, pin.y, pin.at, pin.feet = c, wx, wy, now, feet
	stats.hops = stats.hops + 1
	return true
end

-- How far ahead a pin would show at about SHARE of the way up the screen; nil where none would.
local function reachFor(zoom, focal, width, height, pivot)
	Trail.Camera(yaw, pitch, zoom, focal, width, height, pivot, cam)
	local best, off
	for i = 1, #REACHES do
		local d = REACHES[i]
		local _, sy = Trail.Project(cam, d * cos(yaw), d * sin(yaw), 0)
		if sy and sy > height * 0.12 and sy < height * 0.9 then
			local gap = abs(sy / height - SHARE)
			if not off or gap < off then best, off = d, gap end
		end
	end
	return best
end

local function lead(c, px, py, feet, facing, now, zoom, focal, width, height, pivot)
	local wait = blind <= COAST and HOP or tries < SEEK_FAST and SEEK_HOP or 1
	if pin and now - pin.at < wait then return end
	local way, reach = yaw, nil
	if blind > COAST then
		way = (facing or yaw) + ROUND[tries % #ROUND + 1] * pi / 3
		reach = SEEK[floor(tries / #ROUND) % #SEEK + 1]
		tries = tries + 1
	else
		reach = reachFor(zoom, focal, width, height, pivot) or pitch > 0.6 and REACHES[1] or 40
	end
	for _ = 1, 4 do -- by the map's edge a nearer place may still be on it
		if put(c, px + reach * cos(way), py + reach * sin(way), feet, now) then return end
		reach = reach * 0.6
	end
end

-- The camera now: yaw, pitch and the solve's miss, and whether it was measured this paint (false: carried on from
-- the last reading). nil and why where it is not known: Render then goes by what else it has.
-- ax, ay, d3: the marker in view, as Render reads it (nil: not in view). feet: the character's feet in the walking
-- maps' heights, nil where they are not known.
function Steer.Read(state, c, px, py, ax, ay, d3, zoom, focal, width, height, feet, facing, looking, now, dt)
	if not (c and px and zoom and dt) then return nil, "no place" end
	if not yaw then yaw, pitch = state.yaw or facing, state.pitch end
	if not yaw then return nil, "no facing" end
	local pivot = Trail.PivotHeight()
	-- Under mouselook the character turns with the view.
	if looking and facing and lastFacing then yaw = yaw + turn(facing - lastFacing) end
	lastFacing = facing
	if pin and pin.c ~= c then pin = nil end
	if not pin then
		lead(c, px, py, feet, facing, now, zoom, focal, width, height, pivot)
		if not pin then return nil, "no place on this map for the pin" end
	end
	local rx, ry = pin.x - px, pin.y - py
	local d2 = sqrt(rx * rx + ry * ry)
	local settled = now - pin.at >= SETTLE
	local measured, miss = false, nil
	local climbed = false
	if ax and settled then
		local dz
		dz, climbed = Trail.PinHeight(feet, pin.feet, d2, d3)
		-- (The camera lost: a pin in view lies about the way it looks, and the solve starts from there.)
		local seek = blind > COAST
		local y, p, m = Trail.SolveCamera(rx, ry, ax, ay, zoom, focal, width, height,
			seek and math.atan2(ry, rx) or yaw, seek and 0.35 or pitch, false, dz, pivot)
		if y and m <= 2 and p > -0.35 and not (seek and ay < height * 0.3) then
			-- For a frame or two after a move the game may show the pin where it was. Read as the new place, that
			-- swings the whole view round: a sudden swing waits until it has lasted.
			local swung = readPitch and blind < COAST and (abs(turn(y - yaw)) > SWING_YAW or abs(p - pitch) > SWING_PITCH)
			doubt = swung and doubt + dt or 0
			if swung and doubt < DOUBT then
				stats.refused = stats.refused + 1
			else
				if readPitch and dt > 0 and blind == 0 then
					tilting = 0.5 * tilting + 0.5 * (p - readPitch) / dt
					turning = 0.5 * turning + 0.5 * turn(y - readYaw) / dt
				else
					tilting, turning = 0, 0
				end
				yaw, pitch, readYaw, readPitch, miss, measured = y, p, y, p, m, true
				stats.reads = stats.reads + 1
			end
		end
	end
	if measured then
		blind, tries = 0, 0
	else
		if blind <= COAST and blind + dt > COAST then stats.lost = stats.lost + 1 end
		blind = blind + dt
		if blind <= COAST then
			-- Carried on as it was turning.
			pitch = max(-1.2, min(1.45, pitch + tilting * dt))
			if not looking then yaw = yaw + turning * dt end
		end
	end
	-- On to a better place before it leaves the middle of the view, not after; and where the feet have climbed and
	-- the game's distance can't say what that did to the pin.
	if (settled and not ax) or d2 < 4 or d2 > 260
		or (ax and settled and (ax < width * 0.2 or ax > width * 0.8 or ay < height * 0.3 or ay > height * 0.85))
		or (climbed and now - pin.at > 0.5) then
		lead(c, px, py, feet, facing, now, zoom, focal, width, height, pivot)
	end
	if blind > COAST then return nil, "the steered pin is out of view" end
	return yaw, pitch, miss, measured, d2
end

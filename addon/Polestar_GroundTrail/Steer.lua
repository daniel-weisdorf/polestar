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
local SETTLE = 0.03          -- seconds until a moved pin's marker is read, with no camera to tell its places apart by
local MOVING = 0.35          -- seconds after a move the marker may still show the pin where it was
local EASE = 0.12            -- seconds what is left of a step between two places' readings is eased out over
local COAST = 0.3            -- seconds the camera is carried on for with nothing measuring it, before it counts as lost
local SWING_YAW, SWING_PITCH = 0.12, 0.10 -- radians: a sudden swing larger than this is not believed at once
local DOUBT = 0.25           -- seconds it has to last to be believed

local abs, cos, sin, sqrt, floor, min, max, pi = math.abs, math.cos, math.sin, math.sqrt, math.floor, math.min, math.max, math.pi

local pin                    -- { c, x, y, at, feet }: where the pin is, when it was put there, the feet's height then
local readOld = false          -- whether the last paint's marker still showed the place before (Steer.State)
local was = {}               -- ... and where it was before (x nil: its marker has left there)
local held, heldRate, offRead -- how far the view is turned from the way the character faces, evened out
-- How many frames behind the view the marker is, told from the facing while the view turns with it: how much of
-- a change in the turning the marker does not show yet, over the last seconds. The client's way, so not reset.
local lag, behind, changes = 0, 0, 0
local lastX, lastY, faceStep, lastStep = nil, nil, 0, 0
local easeYaw, easePitch, fresh = 0, 0, false -- what the drawn camera is off the reading by; fresh: another place is read
local yaw, pitch, readYaw, readPitch
local turning, tilting = 0, 0
local blind, doubt, tries = 0, 0, 0
local lastFacing
local weak = false             -- whether the last tilt read was from a place that says little of it (telling)
local cam = {}
local stats = { hops = 0, refused = 0, lost = 0, reads = 0, near = 0 }
-- How far the camera really is (reckonBoom): `yards`, `sure` how well they are known, `drawn` the yards drawn with,
-- `settled` whether the last two times it was measured agree, `zoom` the client's figure they are for, `hopPitch`
-- the tilt when it was last measured, `seen` how many seconds ago that was.
local boom = { sure = 0, seen = 0, settled = true, paint = 0 }
local last = {}                -- the last paint's reading: the pin's place from the character's, and its marker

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
	was.x, easeYaw, easePitch, fresh, weak = nil, 0, 0, false, false
	held, heldRate, offRead = nil, nil, nil
	lastX, lastY, faceStep, lastStep = nil, nil, 0, 0
	boom.yards, boom.drawn, boom.zoom, boom.hopPitch, last.x = nil, nil, nil, nil, nil
end

-- The way the view is turned, from a reading `y`. The character's facing is known to the instant and the view is
-- turned with it, but for what the player drags it round by: so that difference is evened out, the more the
-- steadier it is (a marker read alternately early and late shakes the far end of the trail sideways), and the
-- facing is followed as it is. A view being dragged round the character is taken as read. `tells`: how much of the
-- view the marker's place says (telling).
local function steady(y, facing, dt, dragged, tells)
	local off = turn(y - (facing - lag * faceStep))
	if dragged or not held or dt <= 0 or abs(turn(off - held)) > 0.35 then
		held, heldRate = off, 0
	else
		heldRate = heldRate + (turn(off - offRead) / dt - heldRate) * (1 - math.exp(-dt / 0.12))
		local cutoff = 1 + 14 * abs(heldRate)
		held = held + turn(off - held) * (1 - math.exp(-dt * 2 * pi * cutoff)) * tells
	end
	offRead = off
	return facing + held
end

-- What Render.Probe tells of it.
function Steer.State()
	local active, why = Steer.Active()
	return { active = active, why = why, hops = stats.hops, refused = stats.refused, lost = stats.lost, reads = stats.reads,
		blind = blind, boom = boom.drawn, measuredBoom = stats.near, lag = lag, old = readOld, frozen = Trail.pinLeft, x = pin and pin.x, y = pin and pin.y,
		at = pin and pin.at, feet = pin and pin.feet }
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
	if pin and pin.c == c and not was.x then was.x, was.y, was.feet = pin.x, pin.y, pin.feet end
	pin = pin or {}
	pin.c, pin.x, pin.y, pin.at, pin.feet = c, wx, wy, now, feet
	stats.hops = stats.hops + 1
	return true
end

-- The tilt that puts a place nearest to where its marker shows, for a view turned to `way`. With the turn known
-- the marker's place goes to the tilt, how high it is before how far to the side: solved for both at once, a
-- marker off to the side trades one for the other. nil where the place is behind the view.
local SIDE = 0.1
local function tiltFor(way, tilt, x, y, z, ax, ay, zoom, focal, width, height, pivot)
	local h = 1e-4
	for _ = 1, 5 do
		local ux, uy = Trail.Project(Trail.Camera(way, tilt, zoom, focal, width, height, pivot, cam), x, y, z)
		if not ux then return nil end
		local vx, vy = Trail.Project(Trail.Camera(way, tilt + h, zoom, focal, width, height, pivot, cam), x, y, z)
		if not vx then return nil end
		vx, vy = (vx - ux) / h, (vy - uy) / h
		local grade = SIDE * vx * vx + vy * vy
		if grade < 1 then return nil end
		local step = max(-0.3, min(0.3, (SIDE * (ax - ux) * vx + (ay - uy) * vy) / grade))
		tilt = max(-1.2, min(1.45, tilt + step))
		if abs(step) < 1e-6 then break end
	end
	return tilt
end

-- How much a place's marker says of the tilt, 0 to 1: the view tilts about the character, so a pin beside them
-- hardly moves up or down the screen for it, and a pixel there is many degrees. By how far (of the focal length,
-- a radian) its marker would move.
local TELLS_NONE, TELLS_ALL = 0.08, 0.2
local FACED = 0.02 -- of the focal length: how near its place a marker has to be for the view to be turned as thought
local function telling(way, tilt, x, y, z, zoom, focal, width, height, pivot)
	local _, a = Trail.Project(Trail.Camera(way, tilt, zoom, focal, width, height, pivot, cam), x, y, z)
	local _, b = Trail.Project(Trail.Camera(way, tilt + 1e-3, zoom, focal, width, height, pivot, cam), x, y, z)
	if not (a and b) then return 0 end
	return max(0, min(1, (abs(b - a) / 1e-3 / focal - TELLS_NONE) / (TELLS_ALL - TELLS_NONE)))
end

-- How far the camera is from the character. GetCameraZoom says how far it was asked to be: with a hill, a wall or a
-- tree behind the character the client brings it in, to 6 yards of 30, and says 30 still. Read with 30, a pin 9 yards
-- ahead of a camera lying low is a camera looking steeply down, and the trail stands at the character's shoulders.
-- One pin's marker cannot tell the two apart. Two can: the camera is the same just before and just after the pin is
-- moved, and only at one distance do both places give the same tilt. (On 1.60.1, a camera with nothing behind it:
-- 25.1 yards measured for a zoom of 23.9, both markers then to 0.1 px.)
local BOOM_LEAST, BOOM_OVER = 1, 1.5 -- yards: the nearest it is taken to be, and the furthest over the client's figure
local BOOM_NOISE = 0.002       -- radians the two tilts differ by in a view held still ...
local BOOM_TURNING = 0.7      -- ... and more, by this share of what the view moved between the two paints
local BOOM_IN = 0.8            -- of the client's distance: nearer than this the camera has been brought in
local BOOM_LOOK = 0.03        -- radians the tilt seems to have changed by before the distance is measured again
local BOOM_EASE = 0.06         -- seconds a new distance is gone over to in
local BOOM_STALE = 3           -- seconds after which it is measured again whatever the view does
local BOOM_AGAIN = 0.4         -- seconds between two measures of a camera held in
-- The game's distance to the pin is a paint old and the player's place given to a tenth of a yard: on the run the two
-- distances are out by up to a quarter of a yard, and at Trail.PinHeight's own measure a climb was taken for a pin left
-- behind. Up a hill the tilt was then wrong by half a view and the camera's distance with it.
local LEFT = 0.6               -- yards
local swungIn = false          -- whether it was just found to be another: the tilt read is another too, at once
local function tiltsApart(d, x, y, ax, ay, focal, width, height, pivot)
	local y1, p1, m1 = Trail.SolveCamera(last.x, last.y, last.ax, last.ay, d, focal, width, height, last.yaw, last.pitch, false, last.dz, pivot)
	local y2, p2, m2 = Trail.SolveCamera(x, y, ax, ay, d, focal, width, height, last.yaw, last.pitch, false, 0, pivot)
	if not (y1 and y2) or m1 > 2 or m2 > 2 then return nil end
	return p2 - p1 - tilting * boom.dt
end
local function reckonBoom(x, y, ax, ay, dt, zoom, focal, width, height, pivot)
	boom.dt = dt
	local d, most = boom.yards, zoom + BOOM_OVER
	local grade, e
	for _ = 1, 5 do -- (the difference goes by the distance nearly evenly)
		e = tiltsApart(d, x, y, ax, ay, focal, width, height, pivot)
		local f = e and tiltsApart(d + 0.5, x, y, ax, ay, focal, width, height, pivot)
		if not f then return end
		grade = (f - e) / 0.5
		if abs(grade) < 5e-4 then return end
		local to = max(BOOM_LEAST, min(most, d - e / grade))
		local go = abs(to - d)
		d = to
		if go < 0.02 then break end
	end
	e = tiltsApart(d, x, y, ax, ay, focal, width, height, pivot)
	if not e then return end
	local noise = (BOOM_NOISE + BOOM_TURNING * (abs(tilting) + abs(turning) * 0.3) * dt) / abs(grade)
	if abs(e / grade) > 3 * noise then return end -- the two places cannot be had from one camera
	stats.near = stats.near + 1
	boom.hopPitch = nil
	-- What was measured before counts for less the longer ago it was: a camera can be brought in at any time.
	local before = boom.sure + min(1, 0.2 * boom.seen)
	boom.seen = 0
	local off = d - boom.yards
	boom.settled = abs(off) < max(2 * noise, 0.05 * d)
	if abs(off) > 3 * (noise + before) then
		boom.yards, boom.sure, swungIn = d, noise, true
	else
		local k = before * before / (before * before + noise * noise)
		boom.yards, boom.sure = boom.yards + off * k, before * sqrt(1 - k)
	end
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

-- How far ahead a pin tells best how far the camera is. Where the pin is now, its marker is as good for the camera as
-- it is thought to be as for one brought in (or let out again) and tilted otherwise: the place where the markers for
-- the two would be furthest from each other on the screen, in view of both.
local other = {}
local function telltale(zoom, asked, focal, width, height, pivot)
	if not last.x then return nil end
	local alt = zoom > BOOM_IN * asked and zoom * 0.3 or asked + 1
	local y1, p1, m1 = Trail.SolveCamera(last.x, last.y, last.ax, last.ay, zoom, focal, width, height, last.yaw, last.pitch, false, last.dz, pivot)
	local y2, p2, m2 = Trail.SolveCamera(last.x, last.y, last.ax, last.ay, alt, focal, width, height, last.yaw, last.pitch, false, last.dz, pivot)
	if not (y1 and y2) or m1 > 2 or m2 > 2 then return nil end
	Trail.Camera(y1, p1, zoom, focal, width, height, pivot, cam)
	Trail.Camera(y2, p2, alt, focal, width, height, pivot, other)
	local best, most
	for i = 1, #REACHES do
		local x, y = REACHES[i] * cos(yaw), REACHES[i] * sin(yaw)
		local _, a = Trail.Project(cam, x, y, 0)
		local _, b = Trail.Project(other, x, y, 0)
		if a and b and max(a, b) < height * 0.85 and min(a, b) > height * 0.3 and (not most or abs(a - b) > most)
			and min(abs(a - last.ay), abs(b - last.ay)) > height * 0.03 then -- (seen to jump, too)
			best, most = REACHES[i], abs(a - b)
		end
	end
	return best and most > height * 0.01 and best or nil
end

local function lead(c, px, py, feet, facing, now, zoom, focal, width, height, pivot, apart)
	local wait = apart or blind <= COAST and HOP or tries < SEEK_FAST and SEEK_HOP or 1
	if pin and now - pin.at < wait then return end
	local way, reach = yaw, nil
	if blind > COAST then
		way = (facing or yaw) + ROUND[tries % #ROUND + 1] * pi / 3
		reach = SEEK[floor(tries / #ROUND) % #SEEK + 1]
		tries = tries + 1
	else
		reach = apart and telltale(zoom, boom.zoom, focal, width, height, pivot)
			or reachFor(zoom, focal, width, height, pivot) or pitch > 0.6 and REACHES[1] or 40
	end
	for _ = 1, 4 do -- by the map's edge a nearer place may still be on it
		if put(c, px + reach * cos(way), py + reach * sin(way), feet, now) then return end
		reach = reach * 0.6
	end
end

-- The character's place, unrounded. The client gives it to a tenth of a yard, and running it goes in steps: the
-- whole trail with it, and the tilt read from a near pin. So it is carried on as the character moves, within what
-- the tenth leaves open, and put to the game's distance to the pin, which is not rounded. That is the flat distance
-- (measured on 1.60.1: ten yards up or down a hill make no difference to it) from where the character was the
-- paint before. A client that gives the place whole is taken at its word: the tenths have to show in some places
-- running.
local ROUNDED, UNROUND, SHOWN = 0.1, 0.05, 8 -- yards; seconds the speed is evened out over; places
local spot = { vx = 0, vy = 0, shown = 0 }
local function tenth(v)
	local t = v / ROUNDED
	return abs(t - floor(t + 0.5)) < 0.01
end
function Steer.Place(c, px, py, d3, speed, now, dt)
	if px ~= spot.px or py ~= spot.py then
		spot.px, spot.py, spot.shown = px, py, tenth(px) and tenth(py) and spot.shown + 1 or 0
	end
	if spot.c ~= c or dt <= 0 or dt > 0.25 or abs(px - spot.x) > 1 or abs(py - spot.y) > 1 then
		spot.c, spot.x, spot.y, spot.vx, spot.vy = c, px, py, 0, 0
		return px, py
	end
	if speed == 0 then spot.vx, spot.vy = 0, 0 end
	if spot.shown < SHOWN then
		local k = (1 - math.exp(-dt / UNROUND)) / dt
		spot.vx, spot.vy = spot.vx + (px - spot.x - spot.vx * dt) * k, spot.vy + (py - spot.y - spot.vy * dt) * k
		spot.x, spot.y = px, py
		return px, py
	end
	local ax, ay = spot.x + spot.vx * dt, spot.y + spot.vy * dt
	local k = 1 - math.exp(-dt / 0.3)
	local x, y = ax + (px - ax) * k, ay + (py - ay) * k
	if pin and pin.c == c and d3 and not was.x and now - pin.at > 0.02 then
		local rx, ry = x - spot.vx * dt - pin.x, y - spot.vy * dt - pin.y
		local d = sqrt(rx * rx + ry * ry)
		local miss = d3 - d
		if d > 1 and abs(miss) < 0.3 then x, y = x + rx / d * miss * 0.5, y + ry / d * miss * 0.5 end
	end
	local half = ROUNDED / 2
	x = x + (max(px - half, min(px + half, x)) - x) * 0.5
	y = y + (max(py - half, min(py + half, y)) - y) * 0.5
	x, y = max(px - ROUNDED, min(px + ROUNDED, x)), max(py - ROUNDED, min(py + ROUNDED, y))
	k = (1 - math.exp(-dt / UNROUND)) / dt
	local vx, vy = spot.vx + (x - ax) * k, spot.vy + (y - ay) * k
	if speed then
		local v, top = sqrt(vx * vx + vy * vy), speed * 1.1 + 0.3
		if v > top then vx, vy = vx * top / v, vy * top / v end
	end
	spot.x, spot.y, spot.vx, spot.vy = x, y, vx, vy
	return x, y
end

-- The camera now: yaw, pitch and the solve's miss, and whether it was measured this paint (false: carried on from
-- the last reading). nil and why where it is not known: Render then goes by what else it has.
-- ax, ay, d3: the marker in view, as Render reads it (nil: not in view). feet: the character's feet in the walking
-- maps' heights, nil where they are not known.
function Steer.Read(state, c, px, py, ax, ay, d3, zoom, focal, width, height, feet, facing, looking, now, dt)
	if not (c and px and zoom and dt) then return nil, "no place" end
	if not yaw then yaw, pitch, Trail.pinLeft = state.yaw or facing, state.pitch, nil end
	if not yaw then return nil, "no facing" end
	local pivot = Trail.PivotHeight()
	local asked = zoom
	if boom.zoom ~= asked or not boom.yards then
		-- (Zoomed: a camera with nothing in its way goes along; one brought in stays, unless it is asked nearer.)
		if not boom.yards or boom.yards > BOOM_IN * boom.zoom or boom.yards > asked then boom.yards, boom.drawn = asked, nil end
		boom.sure, boom.zoom, boom.seen, boom.settled = 1, asked, 0, true
	end
	boom.seen = boom.seen + dt
	if asked > 2 then
		boom.drawn = boom.drawn or boom.yards
		boom.drawn = boom.drawn + (boom.yards - boom.drawn) * (1 - math.exp(-dt / BOOM_EASE))
		zoom = boom.yards
	end
	-- Under mouselook the character turns with the view.
	lastStep, faceStep = faceStep, facing and lastFacing and turn(facing - lastFacing) or 0
	if looking then yaw = yaw + faceStep end
	lastFacing = facing
	-- A marker that is behind shows its place from where the character was then.
	local sx, sy = px, py
	if lastX and (lastX - px) ^ 2 + (lastY - py) ^ 2 < 9 then sx, sy = px + (lastX - px) * lag, py + (lastY - py) * lag end
	lastX, lastY = px, py
	if pin and pin.c ~= c then pin = nil end
	if not pin then
		lead(c, px, py, feet, facing, now, zoom, focal, width, height, pivot)
		if not pin then return nil, "no place on this map for the pin" end
	end
	local rx, ry = pin.x - px, pin.y - py
	local d2 = sqrt(rx * rx + ry * ry)
	readOld = false
	local settled = now - pin.at >= SETTLE
	local measured, miss, tells = false, nil, 1
	boom.paint, swungIn = boom.paint + 1, false
	local climbed = false
	-- For a frame or two after a move the game shows the pin where it was. The camera is known well enough to tell
	-- which of the two the marker shows, and either is as good a reading.
	local old = false
	if was.x and (now - pin.at > MOVING or blind > COAST) then was.x, fresh = nil, true end
	if ax and was.x and readPitch then
		Trail.Camera(yaw, max(-1.2, min(1.45, pitch + tilting * dt)), zoom, focal, width, height, pivot, cam)
		local nx, ny = Trail.Project(cam, rx, ry, 0)
		local ox, oy = Trail.Project(cam, was.x - px, was.y - py, 0)
		local still = ox and (not nx or (ox - ax) ^ 2 + (oy - ay) ^ 2 < (nx - ax) ^ 2 + (ny - ay) ^ 2)
		-- (A camera just brought in shows neither where it was thought to be. The marker goes over from the one place
		-- to the other in a jump, though, and the view moves it by little from one paint to the next.)
		if ox and last.x and last.at == boom.paint - 1 then
			local jump = sqrt((ax - last.ax) ^ 2 + (ay - last.ay) ^ 2)
			local swept = (abs(faceStep) + abs(tilting) * dt) * focal
			if jump > height * 0.02 + 1.5 * swept then still = false
			elseif nx and jump < height * 0.005 + 0.5 * swept and (nx - ox) ^ 2 + (ny - oy) ^ 2 > (height * 0.04) ^ 2 then still = true end
		end
		if still then
			old, readOld = true, true
		else
			-- Seen in both places, a paint apart.
			if asked > 2 and last.x and last.at == boom.paint - 1 and blind < COAST and dt < 0.1 then
				reckonBoom(pin.x - sx, pin.y - sy, ax, ay, dt, asked, focal, width, height, pivot)
				zoom = boom.yards
			end
			was.x, fresh = nil, true
		end
		settled = true
	end
	if ax and settled then
		local dz
		local mx, my, md2 = pin.x - sx, pin.y - sy, d2
		if old then
			mx, my = was.x - sx, was.y - sy
			md2 = sqrt(mx * mx + my * my)
			dz = Trail.PinHeight(feet, was.feet, md2, nil) -- (the game's distance may be the new place's by now)
		else
			dz, climbed = Trail.PinHeight(feet, pin.feet, d2, now - pin.at > MOVING and d3 or nil, LEFT)
		end
		-- (The camera lost: a pin in view lies about the way it looks, and the solve starts from there.)
		local seek = blind > COAST
		local y, p, m = Trail.SolveCamera(mx, my, ax, ay, zoom, focal, width, height,
			seek and math.atan2(my, mx) or yaw, seek and 0.35 or pitch, false, dz, pivot)
		if y and m <= 2 and p > -1.1 and not (seek and ay < height * 0.3) then
			last.x, last.y, last.dz, last.ax, last.ay, last.at = mx, my, dz, ax, ay, boom.paint
			last.yaw, last.pitch = y, p
			local dragged = not looking and IsMouseButtonDown and IsMouseButtonDown("LeftButton")
			if held and facing and not seek and not dragged then
				local way = facing - lag * faceStep + held
				local near = abs(turn(way - y)) < 0.05
				tells = telling(way, pitch, mx, my, dz, zoom, focal, width, height, pivot)
				if near or tells < 1 then
					local tilt = tiltFor(way, near and p or pitch, mx, my, dz, ax, ay, zoom, focal, width, height, pivot)
					-- From a pin beside the character neither turn nor tilt can be solved: the turn is the facing's,
					-- then, unless the marker shows that it is not.
					if tilt and not near then
						local ux, uy = Trail.Project(Trail.Camera(way, tilt, zoom, focal, width, height, pivot, cam), mx, my, dz)
						near = ux and (ux - ax) ^ 2 + (uy - ay) ^ 2 < (FACED * focal) ^ 2
						if near then y = way end
					end
					if tilt and near then p = tilt end
				end
				if not near then tells = min(tells, telling(y, p, mx, my, dz, zoom, focal, width, height, pivot)) end
			end
			if tells < 1 and readPitch then p = pitch + (p - pitch) * tells end
			-- A marker that is somewhere else again would swing the whole view round: a sudden swing waits until
			-- it has lasted.
			local swung = readPitch and blind < COAST and (abs(turn(y - yaw)) > SWING_YAW or abs(p - pitch) > SWING_PITCH and not weak)
			if swungIn then swung = false end
			doubt = swung and doubt + dt or 0
			if swung and doubt < DOUBT then
				stats.refused = stats.refused + 1
			else
				if looking and readYaw and blind == 0 and not fresh then
					local change = faceStep - lastStep
					behind = 0.99 * behind + change * (faceStep - turn(y - readYaw))
					changes = 0.99 * changes + change * change
					lag = max(0, min(1.5, behind / (changes + 2e-4)))
				end
				if readPitch and dt > 0 and blind == 0 then
					tilting = 0.5 * tilting + 0.5 * (p - readPitch) / dt
					turning = 0.5 * turning + 0.5 * turn(y - readYaw) / dt
				else
					tilting, turning = 0, 0
				end
				-- Two places never read quite the same: the step is eased out, not shown. (Lost, it starts anew.)
				if seek or not readPitch then
					easeYaw, easePitch = 0, 0
				elseif fresh or blind > 0 then
					easeYaw, easePitch = turn(yaw - y), pitch + (blind > 0 and 0 or tilting * dt) - p - lag * tilting * dt
				end
				local left = fresh and 1 or math.exp(-dt / EASE)
				easeYaw, easePitch, fresh = easeYaw * left, easePitch * left, false
				readYaw, readPitch, miss, measured, weak = y, p, m, true, tells < 1
				yaw, pitch = y + easeYaw + lag * turning * dt, p + easePitch + lag * tilting * dt
				if facing then
					if seek then held = nil end
					local even = steady(y, facing, dt, dragged, tells)
					if not dragged then yaw, easeYaw = even, 0 end
				end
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
			-- Carried on as it was turning, and less and less.
			local on = math.exp(-dt / 0.1)
			tilting, turning = tilting * on, turning * on
			pitch = max(-1.2, min(1.45, pitch + tilting * dt))
			if not looking then yaw = yaw + turning * dt end
		end
	end
	-- The distance is measured again once the tilt seems to have changed (a camera brought in reads as one tilted), and
	-- all the while the camera is held in.
	boom.hopPitch = boom.hopPitch or readPitch
	local measure = asked > 2 and ax and not was.x and ((doubt > 0 or not boom.settled or measured and abs(readPitch - boom.hopPitch) > BOOM_LOOK) and SEEK_HOP
		or measured and boom.yards < BOOM_IN * asked and BOOM_AGAIN or measured and boom.seen > BOOM_STALE and HOP)
	-- On to a better place before it leaves the middle of the view, not after; and where the feet have climbed and
	-- the game's distance can't say what that did to the pin.
	if (settled and not ax) or d2 < 4 or d2 > 260
		or (ax and settled and (ax < width * 0.28 or ax > width * 0.72 or ay < height * 0.38 or ay > height * 0.85))
		or (measured and tells < 1) or (climbed and now - pin.at > 0.5) then
		lead(c, px, py, feet, facing, now, zoom, focal, width, height, pivot)
	elseif measure then
		lead(c, px, py, feet, facing, now, zoom, focal, width, height, pivot, measure)
	end
	if blind > COAST then return nil, "the steered pin is out of view" end
	return yaw, pitch, miss, measured, d2, asked > 2 and boom.drawn or asked
end

-------------------------------------------------------------------------------
--  Transit UI/RouteModel.lua - what the route sheet is showing, and every
--  command that changes it. The single owner of the sheet's `view`:
--    { title, entry, dest, res, ctx, sel, loading, err, demo, trip, multi, stops,
--      inputStops, mode, fixedEnd, multiPlan, suggest, suggestOrig, suggestApplied,
--      suggestLoading, suggestHover, rev, ... }
--  The views (UI/RouteSheet.lua, floating or hosted) only draw it: they listen
--  with M.OnChanged(fn(reason)) and call the commands below.
--
--  Ownership (D4-A): while the view drives a multi-stop trip itself it claims it
--  with Nav.Claim(trip, "sheet") (released with Nav.Release(trip, "sheet")), so
--  Core leaves re-optimising that trip to the sheet.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local M = {}
WS.RouteModel = M
local Nav, State, Jobs, Cat = WS.Nav, WS.State, WS.Jobs, WS.Catalog

local OWNER = "sheet"
local MAX_STOPS = (WS.MultiRoute and WS.MultiRoute.MAX_STOPS) or 6
M.MAX_STOPS = MAX_STOPS

local view                -- the one view (see above), or nil
local revSeq = 0
local claimed             -- the trip this model holds a claim on
local listeners = {}
local ui = {}             -- { show(at), isShown(), resetScroll() } bound by UI/RouteSheet.lua

function M.View() return view end
function M.Bind(t) ui = t or {} end
function M.OnChanged(fn) listeners[#listeners + 1] = fn end

local function nextRev() revSeq = revSeq + 1; return revSeq end
-- a planner job of ours ended (done, or dropped for another foreground job): once the planner is
-- idle, M.RecoverDroppedJob re-plans when the view still waits on it (no polling)
local function watchJob(job)
    if type(job) ~= "table" then return end
    Jobs.OnEnd(job, function() Jobs.WhenIdle(function() if M.RecoverDroppedJob then M.RecoverDroppedJob() end end) end)
end
M.NextRev = nextRev

local function copyArray(arr)
    local out = {}
    if arr then for i = 1, #arr do out[i] = arr[i] end end
    return out
end
M.CopyArray = copyArray

local function cloneStop(e)
    if not e then return nil end
    local k = e.key
    if not k and e.map ~= nil and e.x ~= nil and e.y ~= nil then
        k = string.format("pt:%s:%.1f:%.1f", tostring(e.map), e.x, e.y)
    end
    return { key = k, name = e.name or "Stop", zone = e.zone, kind = e.kind, icon = e.icon, map = e.map, x = e.x, y = e.y, transient = e.transient }
end

local function cloneMultiPlan(mp)
    if not mp then return nil end
    local out = {}
    for k, val in pairs(mp) do out[k] = val end
    if mp.stops then out.stops = copyArray(mp.stops) end
    if mp.orderedStops then out.orderedStops = copyArray(mp.orderedStops) end
    if mp.order then out.order = copyArray(mp.order) end
    if mp.legs then
        local legs = {}
        for i = 1, #mp.legs do
            local l = mp.legs[i]
            if type(l) == "table" then
                local lc = {}
                for lk, lv in pairs(l) do lc[lk] = lv end
                legs[i] = lc
            else
                legs[i] = l
            end
        end
        out.legs = legs
    end
    return out
end

-------------------------------------------------------------------------------
--  Trip helpers
-------------------------------------------------------------------------------
-- the stops already behind the traveller (kept in place by every re-plan)
function M.PrefixEnd(trip)
    if not trip then return 0 end
    return trip.pausedAtStop and (trip.stopIdx or 1) or ((trip.stopIdx or 1) - 1)
end
local prefixEnd = M.PrefixEnd

-- the first stop that may still be moved
function M.MinMoveIdx(trip)
    if not trip then return 1 end
    return trip.pausedAtStop and ((trip.stopIdx or 1) + 1) or (trip.stopIdx or 1)
end

-- the trip the view is following, if it is still the live one
local function activeTrip()
    local t = Nav.Trip()
    if view and view.trip and t and view.trip == t then return t end
    return nil
end
M.ActiveTrip = activeTrip

local function isMulti(v) return v and v.multi and v.stops and #v.stops >= 2 end

-- claim the trip the view drives (a multi-stop trip it follows), release any other
local function syncClaim()
    local v = view
    local want = (v and not v.demo and v.multi and v.stops ~= nil and v.trip) or nil
    if want ~= claimed then
        if claimed then Nav.Release(claimed, OWNER) end
        claimed = want
        if want then Nav.Claim(want, OWNER) end
    elseif want and want.claimedBy ~= OWNER then
        Nav.Claim(want, OWNER)
    end
end
M.SyncClaim = syncClaim
function M.Owns(trip) return trip ~= nil and trip.claimedBy == OWNER end

local function changed(reason)
    syncClaim()
    for i = 1, #listeners do listeners[i](reason) end
end
M.Changed = changed

local function setView(v)
    view = v
    syncClaim()
    return v
end

-- the view now follows ut (a trip Nav returned, or nil)
local function adopt(ut, v)
    v = v or view
    if v then
        v.trip = ut
        v.seenDowngradeSeq = ut and ut._downgradeSeq or 0
    end
    syncClaim()
    return ut
end
M.Adopt = adopt

local function clearSuggest(v)
    if not v then return end
    v.suggest = nil
    v.suggestOrig = nil
    v.suggestApplied = false
    v.suggestHover = false
    v.suggestPrefixEnd = nil
    v.suggestTrip = nil
    v.suggestRefreshSeq = nil
    v.suggestSettingsSeq = nil
    v.suggestLoading = false
    v.suggestFgJob = nil
end
M.ClearSuggest = clearSuggest

local function toSingle(v, trip)
    v.seenDowngradeSeq = trip._downgradeSeq or 0
    v.multi = false
    v.stops = nil
    v.inputStops = nil
    v.multiPlan = nil
    clearSuggest(v)
    v.dest = trip.dest
    v.entry = trip.dest
    v.title = trip.dest and trip.dest.name or v.title
    v.ctx = trip.ctx
    v.sel = trip.sel or 1
end

local function syncOwnedDowngrade(trip)
    local v = view
    if not (v and trip) then return end
    toSingle(v, trip)
    v.res = trip.res or trip.plan
    v.loading = false
    v.fgJob = nil
    v.awaitingSingleReplan = nil
    v.err = nil
    v.rev = nextRev()
end

local function syncOwnedUpgrade(trip)
    local v = view
    if not (v and trip and trip.stops and #trip.stops >= 2) then return end
    v.seenDowngradeSeq = trip._downgradeSeq or 0
    v.multi = true
    v.stops = copyArray(trip.stops)
    v.inputStops = copyArray(trip.stops)
    v.mode = trip.mode or "ordered"
    v.fixedEnd = trip.fixedEnd and true or false
    v.multiPlan = trip.multi
    v.dest = nil
    v.entry = nil
    v.res = nil
    v.ctx = nil
    v.sel = nil
    clearSuggest(v)
    v.loading = false
    v.fgJob = nil
    v.awaitingSingleReplan = nil
    v.err = nil
    v.rev = nextRev()
end

-- the followed trip was downgraded to one stop (or upgraded to several) behind the view's back:
-- follow it. -> true when the view changed
function M.Reconcile(trip)
    local v = view
    if not (v and trip and not v.demo and v.trip == trip) then return false end
    if v.multi and trip.stops == nil and (trip._downgradeSeq or 0) > (v.seenDowngradeSeq or 0) then
        syncOwnedDowngrade(trip)
    elseif not v.multi and trip.stops and #trip.stops >= 2 then
        syncOwnedUpgrade(trip)
    else
        return false
    end
    syncClaim()
    return true
end

-- a view of the trip as it is now
function M.Hydrate(trip)
    if not trip then return nil end
    if trip.stops and #trip.stops >= 2 then
        return setView({
            multi = true,
            stops = copyArray(trip.stops),
            inputStops = copyArray(trip.stops),
            mode = trip.mode or "ordered",
            fixedEnd = trip.fixedEnd and true or false,
            multiPlan = trip.multi,
            trip = trip,
            seenDowngradeSeq = trip._downgradeSeq or 0,
            rev = nextRev(),
        })
    end
    return setView({
        title = trip.dest and trip.dest.name or "?",
        entry = trip.dest,
        dest = trip.dest,
        res = trip.plan or trip.res,
        ctx = trip.ctx,
        sel = trip.sel or 1,
        trip = trip,
        seenDowngradeSeq = trip._downgradeSeq or 0,
        rev = nextRev(),
    })
end

-- the gallery's canned view
function M.SetDemo(v)
    if v then v.demo = true end
    return setView(v)
end

-------------------------------------------------------------------------------
--  Multi-stop planning
-------------------------------------------------------------------------------
-- the trip's leg records cut back to the stops still listed (all of them done)
local function trimmedPlan(v)
    local mp = cloneMultiPlan(v.multiPlan)
    mp.stops = copyArray(v.stops)
    if mp.legs then
        for k = #v.stops + 1, #mp.legs do mp.legs[k] = nil end
        local firstLeg = mp.legs[1]
        local lastLeg = mp.legs[#v.stops]
        if lastLeg and lastLeg.arrive then
            mp.arrive = lastLeg.arrive
            local dep = (firstLeg and firstLeg.depart) or mp.depart or State.Now()
            mp.totalSeconds = lastLeg.arrive - dep
        end
    end
    return mp
end

local function replanMulti()
    if not isMulti(view) then return end
    local v = view
    v.rev = nextRev()
    local rev = v.rev
    v.loading = true
    v.fgJob = nil
    clearSuggest(v)
    v.err = nil
    changed()

    local trip = activeTrip()
    local pre = prefixEnd(trip)
    local prefix, rem = {}, copyArray(v.stops)
    if pre > 0 then
        rem = {}
        for k = 1, pre do prefix[k] = v.stops[k] end
        for k = pre + 1, #v.stops do rem[#rem + 1] = v.stops[k] end
    end

    if trip and #rem == 0 then
        v.loading = false
        v.fgJob = nil
        local ut = adopt(Nav.UpdateMultiStops(v.stops, v.mode, v.fixedEnd, nil), v)
        if ut and ut.multi then
            v.multiPlan = ut.multi
            v.stops = copyArray(ut.stops or v.stops)
        elseif ut then
            v.multi = false
            v.stops = nil
            v.dest = ut.dest
            v.entry = ut.dest
            v.title = ut.dest and ut.dest.name or v.title
            v.res = ut.res or ut.plan
            v.sel = ut.sel or 1
        elseif v.multiPlan then
            v.multiPlan = trimmedPlan(v)
        end
        changed()
        return
    end

    local done = false
    local job = WS.MultiRoute.PlanAsync(rem, { mode = v.mode or "ordered", fixedEnd = v.fixedEnd and true or false }, function(plan, err)
        done = true
        if view ~= v or v.rev ~= rev or not v.multi then return end
        v.fgJob = nil
        v.loading = false
        if not plan or not plan.complete then
            if not trip then v.multiPlan = plan end
            v.err = err or (plan and plan.failedAt and ("Stop " .. tostring(pre + plan.failedAt) .. " unreachable")) or "No way found"
            changed()
            return
        end
        local orderedRem = (v.mode == "fastest" and plan.orderedStops and #plan.orderedStops == #rem) and plan.orderedStops or rem
        if pre > 0 then
            local combined = copyArray(prefix)
            for _, s in ipairs(orderedRem) do combined[#combined + 1] = s end
            v.stops = combined
        else
            v.stops = copyArray(orderedRem)
        end
        v.err = nil
        if trip then
            local ut = adopt(Nav.UpdateMultiStops(v.stops, v.mode, v.fixedEnd, plan), v)
            if ut and ut.multi then
                v.multiPlan = ut.multi
                v.stops = copyArray(ut.stops or v.stops)
            else
                v.multiPlan = plan
            end
        else
            v.multiPlan = plan
        end
        changed()
    end)
    if not done and view == v and v.rev == rev and v.loading then
        v.fgJob = job
        watchJob(job)
    end
end
M.ReplanMulti = replanMulti

-- a still-valid plan of the listed stops (no re-plan needed for a mode or pin flip)
local function validPlan(v)
    return not v.err and v.multiPlan and v.multiPlan.complete and v.multiPlan.legs and #v.multiPlan.legs == #v.stops
end

local function toggleMode()
    local v = view
    if not isMulti(v) or v.loading or v.suggestLoading then return end
    clearSuggest(v)
    if (v.mode or "ordered") == "ordered" then
        v.mode = "fastest"
        if not v.inputStops then v.inputStops = copyArray(v.stops) end
        replanMulti()
    else
        v.mode = "ordered"
        v.inputStops = copyArray(v.stops)
        local ok = validPlan(v)
        if ok then v.multiPlan.mode = "ordered" end
        if activeTrip() and ok then adopt(Nav.UpdateMultiStops(v.stops, "ordered", v.fixedEnd, v.multiPlan)) end
        changed()
    end
end
M.ToggleMode = toggleMode

function M.SetMode(targetMode)
    if not isMulti(view) then return end
    if (view.mode or "ordered") == targetMode then return end
    toggleMode()
end

function M.TogglePin()
    local v = view
    if not isMulti(v) or v.loading or v.suggestLoading then return end
    v.fixedEnd = not v.fixedEnd
    clearSuggest(v)
    if v.mode == "fastest" then
        if v.fixedEnd and v.inputStops and #v.inputStops == #v.stops then
            local want = v.inputStops[#v.inputStops]
            local idx
            for k = #v.stops, prefixEnd(activeTrip()) + 1, -1 do
                if v.stops[k] and want and v.stops[k].key == want.key then idx = k; break end
            end
            if idx and idx < #v.stops then
                local stp = table.remove(v.stops, idx)
                v.stops[#v.stops + 1] = stp
            end
        end
        replanMulti()
    else
        local ok = validPlan(v)
        if ok then v.multiPlan.fixedEnd = v.fixedEnd end
        if activeTrip() and ok then adopt(Nav.UpdateMultiStops(v.stops, v.mode, v.fixedEnd, v.multiPlan)) end
        changed()
    end
end

-- the pin on stop idx: the last stop toggles "end here"; any other moves to the end and is pinned there
function M.PinStopAt(idx)
    local v = view
    if not isMulti(v) or v.loading or v.suggestLoading then return end
    local n = #v.stops
    if not idx or idx < 1 or idx > n then return end
    if idx == n then M.TogglePin(); return end
    if idx < M.MinMoveIdx(activeTrip()) then return end
    local stp = table.remove(v.stops, idx)
    v.stops[#v.stops + 1] = stp
    v.inputStops = copyArray(v.stops)
    v.fixedEnd = true
    clearSuggest(v)
    replanMulti()
end

-------------------------------------------------------------------------------
--  Suggest order (ordered mode): a cheaper order of the remaining stops
-------------------------------------------------------------------------------
local function suggestStale(v, trip, pre)
    local curTrip = activeTrip()
    return curTrip ~= trip or prefixEnd(curTrip) ~= pre
        or (curTrip and ((curTrip._autoRefreshSeq or 0) ~= (v.suggestRefreshSeq or 0) or (curTrip._settingsSeq or 0) ~= (v.suggestSettingsSeq or 0)))
end

local function stampSuggest(v, trip, pre)
    v.suggestTrip = trip
    v.suggestPrefixEnd = pre
    v.suggestRefreshSeq = trip and (trip._autoRefreshSeq or 0) or 0
    v.suggestSettingsSeq = trip and (trip._settingsSeq or 0) or 0
end

function M.RunSuggest()
    local v = view
    if not (isMulti(v) and (v.mode or "ordered") == "ordered") then return end
    if v.loading or v.suggestLoading then return end
    v.rev = nextRev()
    local rev = v.rev

    local trip = activeTrip()
    local pre = prefixEnd(trip)
    local prefix, planStops = {}, v.stops
    if pre > 0 then
        planStops = {}
        for k = 1, pre do prefix[k] = v.stops[k] end
        for k = pre + 1, #v.stops do planStops[#planStops + 1] = v.stops[k] end
    end
    if #planStops < 2 then
        clearSuggest(v)
        changed()
        return
    end
    v.suggestLoading = true
    v.suggestFgJob = nil
    stampSuggest(v, trip, pre)
    changed()

    local sugDone = false
    local sugJob = WS.MultiRoute.PlanAsync(planStops, { mode = "ordered", fixedEnd = v.fixedEnd and true or false, suggest = true, compareWithCurrent = true }, function(plan)
        sugDone = true
        if view ~= v or v.rev ~= rev or not v.multi then return end
        v.suggestFgJob = nil
        if suggestStale(v, trip, pre) then
            clearSuggest(v)
            changed()
            return
        end
        v.suggestLoading = false
        local sug = plan and plan.suggest
        if sug and (sug.fixesUnreachable or ((sug.savedSeconds or 0) > 1e-6 and sug.plan and sug.plan.complete)) then
            if pre > 0 and sug.orderedStops then
                local combined = copyArray(prefix)
                for _, s in ipairs(sug.orderedStops) do combined[#combined + 1] = s end
                sug.orderedStops = combined
            end
            v.suggest = sug
            v.suggestOrig = { stops = copyArray(v.stops), plan = cloneMultiPlan(v.multiPlan), err = v.err }
            v.suggestApplied = false
            stampSuggest(v, trip, pre)
        else
            clearSuggest(v)
        end
        changed()
    end)
    if not sugDone and view == v and v.rev == rev and v.suggestLoading then
        v.suggestFgJob = sugJob
        watchJob(sugJob)
    end
end

function M.Apply()
    local v = view
    if not (v and v.multi and (v.mode or "ordered") == "ordered" and v.suggest and v.suggest.orderedStops and v.suggest.plan) then return end
    if v.suggestApplied then return end
    local trip = activeTrip()
    if not trip and ((v.suggestPrefixEnd or 0) > 0 or (v.suggest.plan.stops and #v.suggest.plan.stops ~= #v.stops)) then
        clearSuggest(v)
        replanMulti()
        return
    end
    v.stops = copyArray(v.suggest.orderedStops)
    v.inputStops = copyArray(v.stops)
    v.err = nil
    v.suggestHover = false
    v.suggestApplied = true
    if trip then
        local ut = adopt(Nav.UpdateMultiStops(v.stops, v.mode, v.fixedEnd, cloneMultiPlan(v.suggest.plan)))
        v.multiPlan = (ut and ut.multi) or cloneMultiPlan(v.suggest.plan)
    else
        v.multiPlan = cloneMultiPlan(v.suggest.plan)
    end
    changed()
end

function M.Revert()
    local v = view
    if not (v and v.multi and (v.mode or "ordered") == "ordered" and v.suggestOrig) then return end
    if not v.suggestApplied then return end
    local trip = activeTrip()
    local orig = v.suggestOrig
    local partial = not trip and orig.plan and orig.plan.stops and #orig.plan.stops ~= #v.stops
    v.stops = copyArray(orig.stops)
    v.inputStops = copyArray(v.stops)
    if partial then
        clearSuggest(v)
        replanMulti()
        return
    end
    v.suggestApplied = false
    local origPlan = cloneMultiPlan(orig.plan)
    local origValid = origPlan and origPlan.complete and origPlan.legs and #origPlan.legs == #v.stops
    if origValid then
        v.err = nil
    else
        v.err = orig.err or (origPlan and not origPlan.complete and origPlan.failedAt and ("Stop " .. tostring(origPlan.failedAt) .. " unreachable")) or "No way found"
    end
    if trip and origValid then
        local ut = adopt(Nav.UpdateMultiStops(v.stops, v.mode, v.fixedEnd, origPlan))
        v.multiPlan = (ut and ut.multi) or origPlan
    else
        v.multiPlan = origValid and origPlan or nil
    end
    changed()
end

-- hovering Apply previews the new ranks
function M.SetSuggestHover(on)
    local v = view
    if on then
        if v and v.multi and v.suggest and not v.suggestApplied and not v.suggestHover then v.suggestHover = true; changed() end
    elseif v and v.suggestHover then
        v.suggestHover = false
        changed()
    end
end

-------------------------------------------------------------------------------
--  Single-destination planning and the commands
-------------------------------------------------------------------------------
local function cloneDest(e)
    return { key = e.key, name = e.name, zone = e.zone, kind = e.kind, icon = e.icon, map = e.map, x = e.x, y = e.y, transient = e.transient }
end

local function receive(v, rev)
    return function(res, ctx, info, entry)
        if view ~= v or v.multi or v.rev ~= rev then return end
        v.fgJob = nil
        v.loading = false
        if not res then v.err = (ctx == "no way found") and "No way found" or ("Cannot plan: " .. tostring(ctx))
        else
            v.res, v.ctx, v.info, v.sel, v.err = res, ctx, info, 1, nil
            if entry then v.entry, v.title, v.dest = entry, entry.name, cloneDest(entry); Cat.PushRecent(entry) end
        end
        changed()
    end
end

local function startPlan(v, at, plan)
    setView(v)
    if ui.resetScroll then ui.resetScroll() end
    if ui.show then ui.show(at) end
    local rev = v.rev
    local job = plan(receive(v, rev))
    if view == v and v.rev == rev and v.loading then v.fgJob = job; watchJob(job) end
end

function M.Clear()
    local v = view
    if v then
        v.loading = false
        v.fgJob = nil
        v.awaitingSingleReplan = nil
        clearSuggest(v)
        v.rev = nextRev()
    end
    setView(nil)
end

function M.PlanTo(entry, at)
    local v = { title = entry.name, entry = entry, dest = cloneDest(entry), loading = true, multi = false, rev = nextRev() }
    startPlan(v, at, function(cb) return Nav.Plan(v.dest, cb) end)
end

function M.PlanFastest(label, cands, at)
    local v = { title = string.lower(label), loading = true, multi = false, rev = nextRev() }
    startPlan(v, at, function(cb) return Cat.PlanFastest(cands, cb) end)
end

function M.AddStop(entry, at, keepView)
    if type(entry) ~= "table" or entry.map == nil or entry.x == nil or entry.y == nil then return false end
    local curTrip = Nav.Trip()
    local v = view
    if curTrip and (not v or v.demo or (not keepView and not (ui.isShown and ui.isShown()) and (v.trip ~= curTrip or (v.multi and not curTrip.stops) or (not v.multi and curTrip.stops and #curTrip.stops >= 2)))) then
        M.Hydrate(curTrip)
    else
        M.Reconcile(curTrip)
    end
    v = view
    if not v or v.demo or (not v.multi and not v.entry and not v.dest) then
        M.PlanTo(entry, at)
        return true
    end
    v.awaitingSingleReplan = nil
    v.fgJob = nil
    if not v.multi then
        local first, second = cloneStop(v.entry or v.dest), cloneStop(entry)
        v.multi = true
        v.stops = { first, second }
        v.inputStops = { first, second }
        v.mode = v.mode or "ordered"
        v.fixedEnd = v.fixedEnd and true or false
        v.multiPlan = nil
        clearSuggest(v)
    else
        if #v.stops >= MAX_STOPS then return false end
        local added = cloneStop(entry)
        v.stops[#v.stops + 1] = added
        v.inputStops = v.inputStops or copyArray(v.stops)
        if #v.inputStops < #v.stops then v.inputStops[#v.inputStops + 1] = added end
        clearSuggest(v)
    end
    if not entry.transient and Cat and Cat.PushRecent then Cat.PushRecent(entry) end
    if ui.show then ui.show(at) end
    replanMulti()
    return true
end

local function sameTarget(a, b)
    if a == b then return true end
    if not (a and b) then return false end
    if a.key and b.key and a.key == b.key then return true end
    return a.map == b.map and a.x == b.x and a.y == b.y and a.name == b.name
end

-- down to one stop while following: hand the trip back to Nav as a single destination
local function downToOne(v, trip, rem)
    if (trip.stopIdx or 1) >= 2 then
        M.Hydrate(trip)
        changed()
        return
    end
    local prevLeg = v.multiPlan and v.multiPlan.legs and v.multiPlan.legs[1]
    local prevRes = (prevLeg and (prevLeg.res or (prevLeg.it and { best = prevLeg.it, alternatives = {} }))) or trip.plan or trip.res
    local prevCtx = (prevLeg and prevLeg.ctx) or trip.ctx
    local same = sameTarget(trip.dest, rem)
    v.rev = nextRev()
    v.loading = not same
    v.fgJob = nil
    v.awaitingSingleReplan = (not same) and true or nil
    v.multi = false
    v.stops = nil
    v.inputStops = nil
    v.multiPlan = nil
    v.entry = rem
    v.dest = rem
    v.title = rem.name
    v.err = nil
    local ut = adopt(Nav.UpdateMultiStops({ rem }, nil, nil, nil), v)
    if v.awaitingSingleReplan then Jobs.WhenIdle(function() if M.RecoverDroppedJob then M.RecoverDroppedJob() end end) end
    if ut then
        if same then
            v.res = ut.res or ut.plan
            v.sel = ut.sel or 1
            v.ctx = ut.ctx
            v.loading = false
            v.awaitingSingleReplan = nil
        else
            v.res = nil
            v.sel = 1
            v.ctx = nil
        end
    else
        v.loading = false
        v.awaitingSingleReplan = nil
        v.res = prevRes
        v.sel = 1
        v.ctx = prevCtx
    end
    changed()
end

function M.RemoveStop(i)
    local v = view
    if not (v and v.multi and v.stops and i and i >= 1 and i <= #v.stops) then return false end
    local trip = activeTrip()
    if trip then
        local cutoff = prefixEnd(trip)
        if i <= cutoff then return false end
        if (not v.err) and not trip.pausedAtStop and cutoff >= 1 and #v.stops <= cutoff + 1 then return false end
    end
    local removed = table.remove(v.stops, i)
    if v.inputStops and removed then
        for k = #v.inputStops, 1, -1 do
            if v.inputStops[k] == removed or (removed.key and v.inputStops[k] and v.inputStops[k].key == removed.key) then
                table.remove(v.inputStops, k)
                break
            end
        end
    end
    clearSuggest(v)
    if #v.stops == 1 then
        if trip then downToOne(v, trip, v.stops[1]) else M.PlanTo(v.stops[1]) end
        return true
    end
    v.fgJob = nil
    replanMulti()
    return true
end

function M.MoveStop(i, dir)
    local v = view
    if not (v and v.multi and v.stops and (v.mode or "ordered") == "ordered") then return false end
    if v.loading or v.suggestLoading then return false end
    local minIdx = M.MinMoveIdx(activeTrip())
    local j = i + (dir or 0)
    if i < minIdx or j < minIdx or i > #v.stops or j > #v.stops or i == j then return false end
    v.stops[i], v.stops[j] = v.stops[j], v.stops[i]
    v.inputStops = copyArray(v.stops)
    clearSuggest(v)
    replanMulti()
    return true
end

function M.Replan()
    local v = view
    if not v or v.demo then return end
    v.awaitingSingleReplan = nil
    if v.multi and v.stops then
        clearSuggest(v)
        replanMulti()
        return
    end
    if not v.dest then return end
    v.rev = nextRev()
    local rev = v.rev
    v.loading, v.err, v.fgJob = true, nil, nil
    clearSuggest(v)
    changed()
    local job = Nav.Plan(v.dest, receive(v, rev))
    if view == v and v.rev == rev and v.loading then
        v.fgJob = job
        watchJob(job)
    end
end

function M.Select(i)
    if not view or view.multi then return end
    view.sel = i
    changed()
end

-- follow the shown route -> true when the view now follows it (the caller closes or re-draws)
function M.Follow()
    local v = view
    if not v or v.loading or v.suggestLoading or v.err then return false end
    local trip = Nav.Trip()
    if v.multi then
        if not (v.multiPlan and v.multiPlan.complete) then return false end
        if not (v.trip and trip == v.trip and trip.stops ~= nil) then
            adopt(Nav.FollowMulti(v.multiPlan, { mode = v.mode, fixedEnd = v.fixedEnd }), v)
        end
        return true
    end
    if not v.res then return false end
    if v.demo then if WS.Pill.Demo then WS.Pill.Demo(v) end; return false end
    if not (v.trip and trip == v.trip and trip.sel == v.sel) then
        adopt(Nav.Follow(v.dest, v.res, v.sel, v.ctx), v)
    end
    return true
end

-------------------------------------------------------------------------------
--  Map preview: the itinerary on screen, drawn on the maps before Start
-------------------------------------------------------------------------------
local preview            -- the preview table this model handed to WS.PhoneMap (nil: none of ours)

-- the preview of the view as it stands (nil while planning, failed, demo or already followed)
local function previewOf(v)
    local trip = activeTrip()
    local following = trip ~= nil and (v and v.multi and (trip.stops ~= nil) or (v and not v.multi and (trip.sel or 1) == (v.sel or 1)))
    if not v or v.demo or v.loading or v.suggestLoading or v.err or following then return nil end
    if v.multi then
        local mp = v.multiPlan
        if not (v.stops and #v.stops >= 2 and mp and mp.complete and mp.legs and #mp.legs == #v.stops) then return nil end
        return { dest = v.stops[#v.stops], stops = v.stops, multi = mp, which = 1 }
    end
    if not (v.res and v.res.best) then return nil end
    return { dest = v.dest or v.entry, res = v.res, which = v.sel or 1 }
end

local function samePreview(a, b)
    return a and b and a.res == b.res and a.which == b.which and a.multi == b.multi and a.stops == b.stops and a.dest == b.dest
end

-- show (true) or clear (false) the shown itinerary on the maps; only ever clears what it drew
function M.SyncPreview(on)
    local PM = WS.PhoneMap
    if not (PM and PM.Preview) then preview = nil; return end
    local want = on and previewOf(view) or nil
    if want then
        if samePreview(preview, want) then return end
        preview = want
        PM.Preview(want)
    elseif preview then
        preview = nil
        PM.Preview(nil)
    end
end

-------------------------------------------------------------------------------
--  Keeping up with the trip
-------------------------------------------------------------------------------
local function wantsReplan(v)
    return (v.multi and v.stops and #v.stops >= 2) or (not v.multi and v.dest)
end

-- a planner job of ours was dropped (pre-empted by another foreground job): plan again
local function recoverDroppedJob()
    local v = view
    if not v or v.demo then return false end
    if v.loading and ((v.fgJob and Jobs.Ended(v.fgJob)) or v.awaitingSingleReplan) and not Jobs.ForegroundBusy() then
        v.loading = false
        v.fgJob = nil
        v.awaitingSingleReplan = nil
        v.rev = nextRev()
        if wantsReplan(v) then
            M.Replan()
        else
            v.err = v.err or "No way found"
            changed()
        end
        return true
    end
    if v.suggestLoading and v.suggestFgJob and Jobs.Ended(v.suggestFgJob) then
        clearSuggest(v)
        v.rev = nextRev()
        changed()
        return true
    end
    return false
end
M.RecoverDroppedJob = recoverDroppedJob

-- the sheet's quarter-second poll -> true when it re-drew (the caller skips its badge repaint)
function M.Poll()
    local v = view
    if not v then return true end
    local trip = Nav.Trip()
    if v.trip and v.trip == trip and not Jobs.ForegroundBusy() and M.Reconcile(trip) then changed(); return true end
    if v.trip and (v.trip.res ~= v.renderedRes or v.trip._rev ~= v.renderedTripRev) then changed(); return true end
    return false
end

local function onStopOrArrived(v)
    local wasAwaiting = v.awaitingSingleReplan
    v.trip = nil
    v.seenDowngradeSeq = nil
    v.awaitingSingleReplan = nil
    local wasKilled = v.loading and ((v.fgJob and Jobs.Ended(v.fgJob)) or wasAwaiting)
    if wasKilled then
        v.loading = false
        v.fgJob = nil
        v.rev = nextRev()
    end
    local sug, orig = v.suggest, v.suggestOrig
    local hasPartial = (sug and sug.plan and sug.plan.stops and v.stops and #sug.plan.stops ~= #v.stops)
        or (orig and orig.plan and orig.plan.stops and v.stops and #orig.plan.stops ~= #v.stops)
    if v.suggestTrip ~= nil or v.suggestPrefixEnd ~= nil or v.suggestLoading or hasPartial then
        clearSuggest(v)
        v.rev = nextRev()
    end
    if wasKilled and not Jobs.ForegroundBusy() and not v.demo and wantsReplan(v) then
        M.Replan()
        return
    end
    changed()
end

-- the followed multi-stop trip moved on (re-planned, paused, stepped): mirror it
local function followMulti(v, ev, trip)
    if v.loading and v.fgJob and (ev == "step" or Jobs.Ended(v.fgJob)) then
        v.loading = false
        v.fgJob = nil
        v.rev = nextRev()
    end
    if v.suggestLoading and v.suggestFgJob and (ev == "step" or Jobs.Ended(v.suggestFgJob)) then
        clearSuggest(v)
        v.rev = nextRev()
    end
    local prevErr = v.err
    local prevLen = v.stops and #v.stops or 0
    if (v.suggest or v.suggestLoading or v.suggestOrig)
        and (v.suggestTrip ~= trip
            or (v.suggestPrefixEnd or 0) ~= prefixEnd(trip)
            or (trip._autoRefreshSeq or 0) ~= (v.suggestRefreshSeq or 0)
            or (trip._settingsSeq or 0) ~= (v.suggestSettingsSeq or 0)) then
        clearSuggest(v)
        v.rev = nextRev()
    end
    v.stops = copyArray(trip.stops)
    v.mode = trip.mode or v.mode
    v.fixedEnd = trip.fixedEnd and true or false
    v.multiPlan = trip.multi
    if not v.loading and trip.multi and trip.multi.complete then
        v.err = nil
    end
    if prevErr or prevLen ~= #trip.stops then
        v.inputStops = copyArray(trip.stops)
        clearSuggest(v)
    end
end

-- the followed single-destination trip was re-planned (or a multi-stop one went down to one stop)
local function followSingle(v, ev, trip)
    if v.multi then
        syncOwnedDowngrade(trip)
        if ev == "replan_failed" then
            v.res = nil
            v.err = "No way found"
        end
        return
    end
    toSingle(v, trip)
    if v.awaitingSingleReplan or v.err or not (v.res and v.res.best) then
        v.res = trip.res or trip.plan
    end
    if ev == "replan_failed" then
        v.loading = false
        v.fgJob = nil
        v.awaitingSingleReplan = nil
        v.res = nil
        v.err = "No way found"
    elseif trip.res and trip.res.best then
        v.loading = false
        v.fgJob = nil
        v.awaitingSingleReplan = nil
        v.err = nil
    elseif not v.loading then
        v.err = nil
    end
end

local TRIP_EV = { replan = true, replan_failed = true, pause = true, step = true, refresh = true }

-- an event about the trip the view follows -> false when it re-planned instead (nothing to draw)
local function onTripEvent(v, ev, trip)
    if v.multi and trip.stops and #trip.stops >= 2 then
        followMulti(v, ev, trip)
    elseif not v.multi and not v.demo and trip.stops and #trip.stops >= 2 then
        syncOwnedUpgrade(trip)
        if ev == "replan_failed" then v.err = "No way found" end
    elseif trip.stops == nil and ((not v.multi and (v.awaitingSingleReplan or (ev == "replan" and trip.res and trip.res.best)))
        or (v.multi and (trip._downgradeSeq or 0) > (v.seenDowngradeSeq or 0) and (ev == "replan" or ev == "replan_failed"))) then
        followSingle(v, ev, trip)
    elseif v.loading and ((v.fgJob and Jobs.Ended(v.fgJob)) or (v.awaitingSingleReplan and (v.multi or trip.stops ~= nil))) and not Jobs.ForegroundBusy() and not v.demo then
        v.loading = false
        v.fgJob = nil
        v.awaitingSingleReplan = nil
        v.rev = nextRev()
        if wantsReplan(v) then
            M.Replan()
            return
        end
    end
    changed()
end

local function onNav(ev, trip)
    local v = view
    if not v then return end
    if (ev == "stop" or ev == "arrived") and v.trip == trip then
        onStopOrArrived(v)
    elseif ev == "settings" or ev == "taxi" then
        if not v.demo and ((v.multi and v.stops) or ((not v.trip or v.trip ~= Nav.Trip()) and v.dest)) then
            M.Replan()
        end
    elseif TRIP_EV[ev] and v.trip == trip then
        onTripEvent(v, ev, trip)
    elseif (ev == "stop" or ev == "arrived" or TRIP_EV[ev]) and not v.demo then
        if ev == "step" and v.suggestLoading and v.suggestFgJob then
            clearSuggest(v)
            v.rev = nextRev()
            if not recoverDroppedJob() then changed() end
            return
        end
        recoverDroppedJob()
    end
    syncClaim()
    if ev == "start" then
        preview = nil           -- the maps drop their preview on Start: nothing of ours left to clear
        changed("start")
    end
end

-- listen to the trip (once; the sheet calls this when it is first built)
function M.Listen()
    if M.listening then return end
    M.listening = true
    Nav.On(onNav)
end

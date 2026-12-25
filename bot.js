// Crosswind: objective-first combined-arms controller for Armor Season 3.
// Paths are computed once from the map, then followed as cardinal tile-to-tile routes.
const FP = 65536;
const TURN = 4096;
const HALF = TURN >> 1;

let rules;
let map;
let ourSide;
let fields = [];
let objectiveCells = [];
let assignments = Object.create(null);
let blockedStep = Object.create(null);
let blockedAge = Object.create(null);
let rememberedMissileTarget = 0;

function tileX(x) { return Math.floor(x / FP); }
function tileY(y) { return Math.floor(y / FP); }
function tileIndex(x, y) { return y * map.width + x; }
function centerX(x) { return x * FP + (FP >> 1); }
function centerY(y) { return y * FP + (FP >> 1); }
function sqr(x) { return x * x; }
function distance(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return (Math.round(Math.atan2(by - ay, bx - ax) * TURN / (2 * Math.PI)) + TURN) & (TURN - 1);
}
function angleDelta(from, to) {
  const d = (to - from) & (TURN - 1);
  return d > HALF ? d - TURN : d;
}
function isOpen(x, y) {
  if (x < 0 || y < 0 || x >= map.width || y >= map.height) return false;
  const cls = map.terrain[y * map.width + x];
  return (rules.terrainSpeed[cls] ?? 0) > 0;
}

function heapPush(nodes, costs, node, cost) {
  let i = nodes.length;
  nodes.push(node);
  costs.push(cost);
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (costs[p] <= cost) break;
    nodes[i] = nodes[p];
    costs[i] = costs[p];
    i = p;
  }
  nodes[i] = node;
  costs[i] = cost;
}

function heapPop(nodes, costs) {
  const node = nodes[0], cost = costs[0];
  const tailNode = nodes.pop(), tailCost = costs.pop();
  if (nodes.length) {
    let i = 0;
    while (true) {
      const left = i * 2 + 1, right = left + 1;
      if (left >= nodes.length) break;
      const child = right < nodes.length && costs[right] < costs[left] ? right : left;
      if (costs[child] >= tailCost) break;
      nodes[i] = nodes[child];
      costs[i] = costs[child];
      i = child;
    }
    nodes[i] = tailNode;
    costs[i] = tailCost;
  }
  return [node, cost];
}

function nearestOpenCell(x, y) {
  const ox = Math.max(0, Math.min(map.width - 1, tileX(x)));
  const oy = Math.max(0, Math.min(map.height - 1, tileY(y)));
  if (isOpen(ox, oy)) return [ox, oy];
  for (let r = 1; r <= 5; r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
      const x1 = ox + dx, y1 = oy + dy;
      if (isOpen(x1, y1)) return [x1, y1];
    }
  }
  return [ox, oy];
}

function makeDistanceField(startX, startY) {
  const [sx, sy] = nearestOpenCell(startX, startY);
  const count = map.width * map.height;
  const best = new Float64Array(count);
  best.fill(Infinity);
  const start = tileIndex(sx, sy);
  best[start] = 0;
  const nodes = [], costs = [];
  heapPush(nodes, costs, start, 0);
  const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  while (nodes.length) {
    const [at, base] = heapPop(nodes, costs);
    if (base !== best[at]) continue;
    const x = at % map.width, y = Math.floor(at / map.width);
    const hereClass = map.terrain[at];
    const hereSpeed = Math.max(0.05, (rules.terrainSpeed[hereClass] ?? 0) / FP);
    for (const [dx, dy] of dirs) {
      const nx = x + dx, ny = y + dy;
      if (!isOpen(nx, ny)) continue;
      const ni = tileIndex(nx, ny);
      const nextSpeed = Math.max(0.05, (rules.terrainSpeed[map.terrain[ni]] ?? 0) / FP);
      const step = 2 / (hereSpeed + nextSpeed);
      const candidate = base + step;
      if (candidate + 1e-9 < best[ni]) {
        best[ni] = candidate;
        heapPush(nodes, costs, ni, candidate);
      }
    }
  }
  return best;
}

function rankObjectives(h) {
  const spawn = h.map.spawns[h.side];
  const sx = centerX(spawn[0]), sy = centerY(spawn[1]);
  return h.objectives.map((obj, index) => {
    const cell = nearestOpenCell(obj.x, obj.y);
    const field = makeDistanceField(obj.x, obj.y);
    const travel = field[tileIndex(spawn[0], spawn[1])];
    const geometric = distance(sx, sy, obj.x, obj.y) / FP;
    const eta = Number.isFinite(travel) ? travel : geometric;
    fields[index] = field;
    objectiveCells[index] = tileIndex(cell[0], cell[1]);
    return { index, obj, eta, value: obj.weight / (1 + eta / 34) };
  }).sort((a, b) => b.value - a.value || a.eta - b.eta);
}

function assignMissions(h) {
  const ordered = rankObjectives(h);
  const primary = ordered[0]?.index ?? -1;
  const alternate = ordered[1]?.index ?? primary;
  const third = ordered[2]?.index ?? alternate;
  let scoutNumber = 0;
  let apcNumber = 0;
  for (const u of h.units) {
    if (u.kind === "scout") {
      const position = scoutNumber++;
      assignments[u.id] = ordered.length > 2 ? (position === 0 ? third : alternate) : alternate;
    } else if (u.kind === "apc") {
      assignments[u.id] = apcNumber++ === 0 ? primary : alternate;
    } else if (u.kind === "missile") {
      assignments[u.id] = primary;
    } else if (u.kind === "mbt") {
      assignments[u.id] = primary;
    } else {
      assignments[u.id] = third;
    }
  }
}

function objectiveOccupiedByUs(index, obs) {
  const obj = obs.objectives[index];
  if (!obj) return false;
  const r2 = sqr(obj.radius);
  return obs.units.some(u => u.alive && sqr(u.x - obj.x) + sqr(u.y - obj.y) <= r2);
}

function chooseMission(u, obs) {
  let index = assignments[u.id] ?? 0;
  const current = obs.objectives[index];
  if (!current) return -1;
  const inside = sqr(u.x - current.x) + sqr(u.y - current.y) <= sqr(current.radius * 0.82);
  if (current.owner === ourSide && current.state === "held" && !inside && objectiveOccupiedByUs(index, obs)) {
    let best = -1, bestScore = -Infinity;
    for (let i = 0; i < obs.objectives.length; i++) {
      const candidate = obs.objectives[i];
      if (candidate.owner === ourSide && candidate.state === "held" && objectiveOccupiedByUs(i, obs)) continue;
      const d = distance(u.x, u.y, candidate.x, candidate.y) / FP;
      const score = candidate.weight / (1 + d / 30);
      if (score > bestScore) { bestScore = score; best = i; }
    }
    if (best >= 0) index = best;
  }
  return index;
}

function tileRoute(u, index, obs) {
  const obj = obs.objectives[index];
  const range = Math.max(FP * 0.35, obj.radius * 0.82);
  if (distance(u.x, u.y, obj.x, obj.y) <= range) return null;
  const field = fields[index];
  if (!field) return [obj.x, obj.y];
  const x = tileX(u.x), y = tileY(u.y);
  if (x < 0 || y < 0 || x >= map.width || y >= map.height) return [obj.x, obj.y];
  const here = tileIndex(x, y);
  const neighbors = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  let chosen = -1, chosenCost = Infinity;
  const lastBad = blockedStep[u.id];
  const badTicks = blockedAge[u.id] ?? 0;
  for (const [dx, dy] of neighbors) {
    const nx = x + dx, ny = y + dy;
    if (!isOpen(nx, ny)) continue;
    const ni = tileIndex(nx, ny);
    let cost = field[ni];
    if (!Number.isFinite(cost)) continue;
    if (ni === lastBad && badTicks > 0) cost += badTicks * 1.8;
    const px = centerX(nx), py = centerY(ny);
    for (const ally of obs.units) {
      if (!ally.alive || ally.id === u.id || rules.units[ally.kind]?.air) continue;
      const radius = rules.units[u.kind].radius + rules.units[ally.kind].radius + FP * 0.15;
      if (sqr(ally.x - px) + sqr(ally.y - py) < sqr(radius)) cost += 2.5;
    }
    const aimAngle = angleTo(u.x, u.y, px, py);
    cost += Math.abs(angleDelta(u.heading, aimAngle)) / TURN * 0.13;
    if (cost < chosenCost) { chosenCost = cost; chosen = ni; }
  }
  if (chosen < 0) return [obj.x, obj.y];
  const nx = chosen % map.width, ny = Math.floor(chosen / map.width);
  return [centerX(nx), centerY(ny), chosen];
}

function nextDirectionTurns(field, nextCell) {
  const x = nextCell % map.width, y = Math.floor(nextCell / map.width);
  const hereCost = field[nextCell];
  const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  let best = Infinity, dxBest = 0, dyBest = 0;
  for (const [dx, dy] of dirs) {
    const nx = x + dx, ny = y + dy;
    if (!isOpen(nx, ny)) continue;
    const c = field[tileIndex(nx, ny)];
    if (c < best && c < hereCost) { best = c; dxBest = dx; dyBest = dy; }
  }
  return [dxBest, dyBest];
}

function evasionWaypoint(u, obs) {
  let warning = null;
  for (const shot of obs.incoming) {
    if (shot.ticks > 25) continue;
    const d = distance(u.x, u.y, shot.x, shot.y);
    if (d > FP * 5.5) continue;
    if (!warning || d < warning.d) warning = { shot, d };
  }
  if (!warning) return null;
  const x = tileX(u.x), y = tileY(u.y);
  const steps = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  let best = null, bestScore = -Infinity;
  for (const [dx, dy] of steps) {
    if (!isOpen(x + dx, y + dy)) continue;
    const px = centerX(x + dx), py = centerY(y + dy);
    const away = distance(px, py, warning.shot.x, warning.shot.y);
    const turnPenalty = Math.abs(angleDelta(u.heading, angleTo(u.x, u.y, px, py))) * FP / TURN;
    const score = away - turnPenalty * 0.12;
    if (score > bestScore) { bestScore = score; best = [px, py, tileIndex(x + dx, y + dy)]; }
  }
  return best && bestScore > warning.d + FP * 0.1 ? best : null;
}

function movementOrder(u, spec, goal, index, obs) {
  if (!goal || !obs.canMove) return { id: u.id };
  const order = { id: u.id };
  const field = fields[index];
  let [gx, gy, nextCell] = goal;
  const emergency = evasionWaypoint(u, obs);
  if (emergency) [gx, gy, nextCell] = emergency;
  const wanted = angleTo(u.x, u.y, gx, gy);
  const delta = angleDelta(u.heading, wanted);
  const turnRate = Math.max(1, spec.turnRate);
  order.steer = Math.max(-FP, Math.min(FP, Math.round(delta * FP / turnRate)));

  const remaining = distance(u.x, u.y, gx, gy);
  let stopAtBend = false;
  if (!emergency && field && nextCell !== undefined) {
    const hereX = tileX(u.x), hereY = tileY(u.y);
    const currentCell = tileIndex(hereX, hereY);
    let dx = Math.sign(nextCell % map.width - hereX);
    let dy = Math.sign(Math.floor(nextCell / map.width) - hereY);
    if (currentCell === nextCell) { dx = 0; dy = 0; }
    if (dx || dy) {
      const [afterX, afterY] = nextDirectionTurns(field, nextCell);
      if ((afterX || afterY) && (afterX !== dx || afterY !== dy) && remaining < FP * 0.72) stopAtBend = true;
    }
  }

  if (Math.abs(delta) > 150) order.throttle = 0;
  else if (stopAtBend) order.throttle = Math.round(FP * 0.28);
  else order.throttle = FP;
  if (remaining < FP * 0.2 && !emergency) order.throttle = 0;
  if (u.blocked) {
    const old = blockedStep[u.id];
    if (old !== undefined) blockedAge[u.id] = Math.min(5, (blockedAge[u.id] ?? 0) + 1);
  } else {
    blockedAge[u.id] = Math.max(0, (blockedAge[u.id] ?? 0) - 1);
  }
  if (nextCell !== undefined) blockedStep[u.id] = nextCell;
  return order;
}

function contactScore(c, d, maxRange) {
  const threat = c.kind === "missile" ? 6 : c.kind === "mbt" ? 5 : c.kind === "artillery" ? 4.5 :
    c.kind === "apc" ? 3.2 : c.kind === "engineer" ? 2.7 : c.kind === "scout" ? 2.4 : c.kind === "drone" ? 1.6 : 1;
  return threat + (1 - (c.hpFrac ?? 65536) / 65536) * 1.2 - d / Math.max(FP, maxRange) * 0.7;
}

function selectContact(u, spec, contacts, missileOnly) {
  const candidates = [];
  for (const c of contacts) {
    const d = distance(u.x, u.y, c.x, c.y);
    if (missileOnly) {
      if (d < spec.gun.minRange || d > spec.gun.maxRange) continue;
    } else {
      if (spec.gun.antiAir === false && rules.units[c.kind]?.air) continue;
      if (spec.gun.mode === "none" && !spec.secondary) continue;
      const max = spec.gun.mode === "none" ? spec.secondary.maxRange : spec.gun.maxRange;
      if (d > max) continue;
    }
    candidates.push({ c, d, score: contactScore(c, d, missileOnly ? spec.gun.maxRange : (spec.gun.maxRange || spec.secondary?.maxRange)) });
  }
  if (missileOnly && rememberedMissileTarget) {
    const old = candidates.find(x => x.c.id === rememberedMissileTarget);
    if (old) return old;
  }
  candidates.sort((a, b) => b.score - a.score || a.d - b.d);
  return candidates[0] ?? null;
}

function predictedAim(u, contact, spec, currentDistance) {
  const shellSpeed = Math.max(1, spec.gun.shellSpeed ?? FP);
  const ticks = Math.max(0, Math.min(18, currentDistance / shellSpeed));
  const radians = contact.heading * 2 * Math.PI / TURN;
  return [
    Math.round(contact.x + Math.cos(radians) * (contact.speed ?? 0) * ticks),
    Math.round(contact.y + Math.sin(radians) * (contact.speed ?? 0) * ticks),
  ];
}

function friendlyLaneBlocked(u, aim, obs) {
  const vx = aim[0] - u.x, vy = aim[1] - u.y;
  const length2 = vx * vx + vy * vy;
  if (!length2) return false;
  for (const ally of obs.units) {
    if (!ally.alive || ally.id === u.id || rules.units[ally.kind]?.air) continue;
    const t = ((ally.x - u.x) * vx + (ally.y - u.y) * vy) / length2;
    if (t <= 0.04 || t >= 0.96) continue;
    const px = u.x + t * vx, py = u.y + t * vy;
    const safe = rules.units[ally.kind].radius + FP * 0.18;
    if (sqr(ally.x - px) + sqr(ally.y - py) < sqr(safe)) return true;
  }
  return false;
}

function weaponOrder(u, spec, obs, order) {
  if (spec.gun.lockTicks) {
    const pick = selectContact(u, spec, obs.contacts, true);
    if (!pick) {
      if (u.id === rememberedMissileTarget) rememberedMissileTarget = 0;
      return;
    }
    const c = pick.c;
    rememberedMissileTarget = c.id;
    order.target = c.id;
    if (u.reload === 0 && u.ammo !== 0 && u.lockTarget === c.id && u.lockTicks >= spec.gun.lockTicks - 1) order.fire = true;
    return;
  }

  const pick = selectContact(u, spec, obs.contacts, false);
  if (!pick) return;
  const c = pick.c;
  if (spec.gun.mode === "none") {
    if (u.reload2 === 0 && pick.d <= spec.secondary.maxRange) order.fire = true;
    return;
  }
  if (spec.gun.mode !== "direct") return;
  const aim = predictedAim(u, c, spec, pick.d);
  order.aimAt = aim;
  const wanted = angleTo(u.x, u.y, aim[0], aim[1]);
  const aimed = Math.abs(angleDelta(u.turret, wanted)) <= spec.gun.aimTolerance;
  if (u.reload === 0 && u.ammo !== 0 && aimed && !friendlyLaneBlocked(u, aim, obs)) order.fire = aim;
}

globalThis.controller = {
  draft(h) {
    if (!h.draft) return undefined;
    const squad = ["mbt", "apc", "apc", "scout"];
    const total = squad.reduce((sum, kind) => sum + (h.draft.costs[kind] ?? 999), 0);
    return squad.length >= h.draft.min && squad.length <= h.draft.max && total <= h.draft.budget &&
      squad.every(kind => h.draft.roster.includes(kind)) ? squad : undefined;
  },

  hello(h) {
    rules = h.rules;
    map = h.map;
    ourSide = h.side;
    fields = [];
    objectiveCells = [];
    assignments = Object.create(null);
    blockedStep = Object.create(null);
    blockedAge = Object.create(null);
    rememberedMissileTarget = 0;
    assignMissions(h);
  },

  tick(obs) {
    const orders = [];
    for (const unit of obs.units) {
      if (!unit.alive) continue;
      const spec = rules.units[unit.kind];
      const mission = chooseMission(unit, obs);
      const goal = mission >= 0 ? tileRoute(unit, mission, obs) : null;
      const order = movementOrder(unit, spec, goal, mission, obs);
      weaponOrder(unit, spec, obs, order);
      orders.push(order);
    }
    return { units: orders };
  },
};

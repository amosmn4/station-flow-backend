"use strict";
const bcrypt = require("bcryptjs");

const areas = [
  { key: "shifts", label: "Fuel shifts", note: "Open and close shifts, readings, dips and settlement" },
  { key: "setup", label: "Pumps, tanks & prices", note: "Pumps, nozzles, starting readings, tanks and prices" },
  { key: "finance", label: "Finance", note: "Fleet clients, payments, purchases, suppliers and balance sheet" },
  { key: "staff", label: "Staff", note: "Staff details, usual pumps, shortages and repayments" },
  { key: "reports", label: "Reports", note: "Sales, attendant, deficit, stock and monthly reports" },
  { key: "users", label: "Users & roles", note: "People who sign in, their roles and the business profile" },
];
const levels = ["none", "view", "edit", "manage"];
const rank = level => Math.max(0, levels.indexOf(level));
const full = Object.fromEntries(areas.map(area => [area.key, "manage"]));

const builtIn = [
  { key: "manager", name: "Station manager", description: "Runs one station day to day.",
    permissions: { shifts: "manage", setup: "manage", finance: "edit", staff: "manage", reports: "view", users: "none" } },
  { key: "supervisor", name: "Supervisor", description: "Opens and closes shifts on the forecourt.",
    permissions: { shifts: "edit", setup: "view", finance: "none", staff: "view", reports: "view", users: "none" } },
  { key: "finance", name: "Finance", description: "Fleet accounts, payments, purchases and suppliers.",
    permissions: { shifts: "view", setup: "none", finance: "manage", staff: "view", reports: "view", users: "none" } },
];

const legacyKinds = { staff: "staff", pump: "setup", nozzle: "setup", client: "finance", invoice: "finance", payment: "finance", shift: "shifts", station: "users", manager: "users" };
const rules = [
  [/^\/?$|^\/workspace$|^\/fuel\/setup$|^\/fuel-prices$/, "GET", null],
  [/^\/managers/, null, "users", "manage"],
  [/^\/maintain\/([^/]+)\/[^/]+\/([^/]+)$/, "POST", match => [legacyKinds[match[1]] ?? "owner", match[2] === "edit" ? "edit" : "manage"]],
  [/^\/fuel\/shifts/, null, "shifts"],
  [/^\/fuel\/(clients|payments|suppliers|purchases|balance)/, null, "finance"],
  [/^\/fuel\/imports?(\/|$)/, null, "setup", "manage"],
  [/^\/fuel\/(tanks|nozzles|settings)/, null, "setup"],
  [/^\/fuel\/staff/, null, "staff"],
  [/^\/fuel\/reports/, null, "reports"],
  [/^\/(pumps|fuel-prices)/, null, "setup"],
  [/^\/(staff|clock|clocks)(\/|$)/, null, "staff"],
  [/^\/shifts\/[^/]+\/close$|^\/shifts$/, null, "shifts"],
  [/^\/ledger\/[^/]+\/[^/]+\/[^/]+$/, "POST", "finance", "manage"],
  [/^\/ledger/, null, "finance"],
  [/^\/(report|saved-reports|fuel-sales|collection-report)(\/|$)/, null, "reports"],
  [/^\/transactions$/, "GET", "reports"],
];

function requirement(method, path) {
  const wanted = method === "GET" ? "view" : "edit";
  for (const [pattern, only, area, level] of rules) {
    const match = path.match(pattern);
    if (!match || (only && only !== method)) continue;
    if (typeof area === "function") { const [key, need] = area(match); return { area: key, level: need }; }
    return area ? { area, level: level ?? wanted } : null;
  }
  return { area: "owner", level: "manage" };
}

function clean(permissions) {
  const given = permissions && typeof permissions === "object" ? permissions : {};
  return Object.fromEntries(areas.map(area => [area.key, levels.includes(given[area.key]) ? given[area.key] : "none"]));
}

function registerAccess(router, { prisma, requireCondition: ensure, text, send, sendNotice, passwordProblem, bcryptRounds }) {
  const seeded = new Set();
  async function seedRoles(businessId, db = prisma) {
    if (seeded.has(businessId)) return;
    for (const role of builtIn) {
      await db.accessRole.upsert({ where: { businessId_key: { businessId, key: role.key } }, update: {}, create: { ...role, businessId } });
    }
    seeded.add(businessId);
  }
  const managerRole = businessId => prisma.accessRole.findUnique({ where: { businessId_key: { businessId, key: "manager" } } });

  async function accessFor(user) {
    if (user.activeRole === "Admin") return { owner: true, permissions: full, role: { id: "owner", name: "Owner" } };
    await seedRoles(user.businessId);
    const role = user.roleId ? await prisma.accessRole.findFirst({ where: { id: user.roleId, businessId: user.businessId, archivedAt: null } }) : null;
    const usable = role ?? await managerRole(user.businessId);
    return { owner: false, permissions: clean(usable.permissions), role: { id: usable.id, name: usable.name } };
  }

  function allowed(access, area, level) {
    if (access.owner) return true;
    if (area === "owner") return false;
    return rank(access.permissions[area]) >= rank(level);
  }

  async function guard(req, res, next) {
    req.access ??= await accessFor(req.operator);
    const need = requirement(req.method, req.path.replace(/\/$/, "") || "/");
    if (need && !allowed(req.access, need.area, need.level)) {
      const label = areas.find(area => area.key === need.area)?.label;
      ensure(false, label ? `Your role (${req.access.role.name}) cannot ${need.level === "view" ? "see" : need.level === "edit" ? "record" : "change"} ${label}.`
        : "Only the business owner can do this.", 403);
    }
    next();
  }

  const ownerOnly = req => ensure(req.admin && req.business, "Only the business owner can manage users and roles.", 403);
  const optional = (value, label, max = 190) => typeof value === "string" && value.trim() ? text(value, label, max) : null;

  router.get("/access", async (req, res) => {
    if (req.system) {
      send(res, { system: true, owner: false, permissions: Object.fromEntries(areas.map(area => [area.key, "none"])), role: { id: "system", name: "System admin" },
        areas, levels, allStations: false, homeLocation: null, business: null });
      return;
    }
    req.access ??= await accessFor(req.operator);
    const business = req.business;
    send(res, { ...req.access, system: false, areas, levels, allStations: req.admin || !!req.operator.allStations, homeLocation: req.operator.homeLocation, business });
  });

  router.post("/business", async (req, res) => {
    ownerOnly(req);
    const body = req.body;
    const kraPin = optional(body.kraPin, "KRA PIN", 20)?.toUpperCase() ?? null;
    ensure(!kraPin || /^[AP]\d{9}[A-Z]$/.test(kraPin), "A KRA PIN looks like P051234567X.");
    const email = optional(body.email, "Email");
    ensure(!email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Enter a valid email address.");
    const data = { name: text(body.name, "Business name"), kraPin, regNo: optional(body.regNo, "Registration number", 60),
      phone: optional(body.phone, "Phone", 60), email, address: optional(body.address, "Address"), };
    send(res, await prisma.business.update({ where: { id: req.business.id }, data }));
  });

  router.get("/team", async (req, res) => {
    ownerOnly(req);
    const businessId = req.business.id;
    await seedRoles(businessId);
    const manager = await managerRole(businessId);
    const [users, roles, stations] = await Promise.all([
      prisma.user.findMany({ where: { businessId, status: { not: "Inactive" } }, orderBy: [{ activeRole: "asc" }, { name: "asc" }],
        select: { id: true, name: true, email: true, status: true, activeRole: true, roleId: true, homeLocation: true, allStations: true, lastLogin: true } }),
      prisma.accessRole.findMany({ where: { businessId, archivedAt: null }, orderBy: { createdAt: "asc" }, include: { _count: { select: { users: true } } } }),
      prisma.station.findMany({ where: { businessId, archivedAt: null }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ]);
    const inactive = await prisma.user.findMany({ where: { businessId, status: "Inactive", activeRole: "Manager" }, orderBy: { name: "asc" },
      select: { id: true, name: true, email: true, status: true, activeRole: true, roleId: true, homeLocation: true, allStations: true, lastLogin: true } });
    send(res, { users: [...users, ...inactive].map(user => ({ ...user, roleId: user.activeRole === "Admin" ? "owner" : user.roleId ?? manager.id })),
      roles: roles.map(({ _count, ...role }) => ({ ...role, permissions: clean(role.permissions), users: _count.users, builtIn: !!role.key })), stations, areas, levels });
  });

  async function placement(req) {
    const body = req.body, businessId = req.business.id;
    await seedRoles(businessId);
    const role = await prisma.accessRole.findFirst({ where: { id: String(body.roleId ?? ""), businessId, archivedAt: null } });
    ensure(role, "Choose a role.", 404);
    const allStations = body.stationId === "all";
    let homeLocation = null;
    if (!allStations) {
      const station = await prisma.station.findFirst({ where: { id: String(body.stationId ?? ""), businessId, archivedAt: null } });
      ensure(station, "Choose the station this person works at, or all stations.", 404);
      homeLocation = station.id;
    }
    return { roleId: role.id, allStations, homeLocation };
  }

  async function hashed(password, email) {
    const problem = passwordProblem(password, email);
    ensure(!problem, problem);
    return bcrypt.hash(password, bcryptRounds);
  }

  router.post("/team/users", async (req, res) => {
    ownerOnly(req);
    const name = text(req.body.name, "Full name");
    const email = text(req.body.email, "Email", 190).toLowerCase();
    ensure(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Enter a valid email address.");
    ensure(!await prisma.user.findUnique({ where: { email } }), "Someone already signs in with this email.", 409);
    const place = await placement(req);
    const password = await hashed(req.body.password, email);
    const user = await prisma.user.create({ data: { name, email, password, activeRole: "Manager", businessId: req.business.id, ...place }, select: { id: true, name: true, email: true } });
    await prisma.auditLog.create({ data: { userId: req.operator.id, action: "access.user.create", subject: user.id, detail: `${name} added with role ${place.roleId}.` } });
    send(res, { user, emailStatus: await sendNotice(user, false) }, 201);
  });

  router.post("/team/users/:userId", async (req, res) => {
    ownerOnly(req);
    const target = await prisma.user.findFirst({ where: { id: req.params.userId, businessId: req.business.id, activeRole: "Manager" } });
    ensure(target, "User not found.", 404);
    const status = req.body.status === "Inactive" ? "Inactive" : "Active";
    const data = { name: text(req.body.name, "Full name"), ...await placement(req), status };
    if (status === "Inactive" && target.status !== "Inactive") data.passwordVersion = { increment: 1 };
    if (status === "Active" && target.status === "Inactive") data.passwordVersion = { increment: 1 };
    const user = await prisma.user.update({ where: { id: target.id }, data, select: { id: true, name: true, status: true } });
    if (status === "Inactive") await prisma.refreshToken.updateMany({ where: { userId: target.id }, data: { revoked: true } });
    await prisma.auditLog.create({ data: { userId: req.operator.id, action: "access.user.update", subject: target.id, detail: `${user.name}: role ${data.roleId}, ${status}.` } });
    send(res, user);
  });

  router.post("/team/users/:userId/password", async (req, res) => {
    ownerOnly(req);
    const target = await prisma.user.findFirst({ where: { id: req.params.userId, businessId: req.business.id, activeRole: "Manager", status: { not: "Inactive" } } });
    ensure(target, "User not found.", 404);
    const password = await hashed(req.body.password, target.email);
    await prisma.user.update({ where: { id: target.id }, data: { password, passwordVersion: { increment: 1 }, status: "Active",
      inviteToken: null, inviteTokenExpiry: null, pinHash: null, loginAttempts: 0, lockedUntil: null } });
    await prisma.refreshToken.updateMany({ where: { userId: target.id }, data: { revoked: true } });
    await prisma.auditLog.create({ data: { userId: req.operator.id, action: "access.user.password", subject: target.id, detail: "Owner reset the password." } });
    send(res, { emailStatus: await sendNotice(target, true) });
  });

  router.post("/team/roles", async (req, res) => {
    ownerOnly(req);
    const name = text(req.body.name, "Role name", 60);
    ensure(!await prisma.accessRole.findFirst({ where: { name, businessId: req.business.id } }), "A role with this name already exists.", 409);
    send(res, await prisma.accessRole.create({ data: { businessId: req.business.id, name, description: optional(req.body.description, "Description"), permissions: clean(req.body.permissions) } }), 201);
  });

  router.post("/team/roles/:roleId", async (req, res) => {
    ownerOnly(req);
    await seedRoles(req.business.id);
    const role = await prisma.accessRole.findFirst({ where: { id: req.params.roleId, businessId: req.business.id, archivedAt: null }, include: { _count: { select: { users: true } } } });
    ensure(role, "Role not found.", 404);
    if (req.body.remove === true) {
      ensure(!role.key, "Built-in roles cannot be removed. Change their rights instead.", 409);
      ensure(!role._count.users, "Move the people in this role to another role first.", 409);
      send(res, await prisma.accessRole.update({ where: { id: role.id }, data: { archivedAt: new Date(), name: `${role.name} (removed ${role.id.slice(-4)})`.slice(0, 60) } }));
      return;
    }
    const name = text(req.body.name, "Role name", 60);
    ensure(!await prisma.accessRole.findFirst({ where: { name, businessId: req.business.id, id: { not: role.id } } }), "A role with this name already exists.", 409);
    const saved = await prisma.accessRole.update({ where: { id: role.id }, data: { name, description: optional(req.body.description, "Description"), permissions: clean(req.body.permissions) } });
    await prisma.auditLog.create({ data: { userId: req.operator.id, action: "access.role.update", subject: role.id, detail: `${name}: ${JSON.stringify(saved.permissions)}` } });
    send(res, saved);
  });

  return { guard, accessFor, seedRoles };
}

module.exports = { registerAccess, requirement, areas, levels, builtIn };

"use strict";
const bcrypt = require("bcryptjs");

function registerSystem(router, { prisma, requireCondition: ensure, text, send, sendNotice, passwordProblem, bcryptRounds, seedRoles }) {
  const only = req => ensure(req.system, "Only the system admin can manage businesses.", 403);
  const optional = (value, label, max = 190) => typeof value === "string" && value.trim() ? text(value, label, max) : null;
  const ownerFields = { id: true, name: true, email: true, status: true, lastLogin: true };

  function details(body) {
    const kraPin = optional(body.kraPin, "KRA PIN", 20)?.toUpperCase() ?? null;
    ensure(!kraPin || /^[AP]\d{9}[A-Z]$/.test(kraPin), "A KRA PIN looks like P051234567X.");
    const email = optional(body.email, "Business email");
    ensure(!email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Enter a valid business email address.");
    return { name: text(body.name, "Business name"), kraPin, regNo: optional(body.regNo, "Registration number", 60),
      phone: optional(body.phone, "Phone", 60), email, address: optional(body.address, "Address") };
  }

  async function ownerAccount(body) {
    const name = text(body.ownerName, "Owner name");
    const email = text(body.ownerEmail, "Owner email", 190).toLowerCase();
    ensure(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Enter a valid owner email address.");
    ensure(!await prisma.user.findUnique({ where: { email } }), "Someone already signs in with this email.", 409);
    const problem = passwordProblem(body.ownerPassword, email);
    ensure(!problem, problem);
    return { name, email, password: await bcrypt.hash(body.ownerPassword, bcryptRounds), activeRole: "Admin" };
  }

  const audit = (req, action, subject, detail) => prisma.auditLog.create({ data: { userId: req.operator.id, action, subject, detail } });

  router.get("/system/businesses", async (req, res) => {
    only(req);
    const businesses = await prisma.business.findMany({ orderBy: { createdAt: "desc" },
      include: { users: { where: { activeRole: "Admin" }, select: ownerFields, orderBy: { name: "asc" } }, _count: { select: { stations: true, users: true } } } });
    send(res, businesses.map(({ users, _count, ...business }) => ({ ...business, owners: users, stations: _count.stations, people: _count.users })));
  });

  router.post("/system/businesses", async (req, res) => {
    only(req);
    const data = details(req.body);
    const owner = await ownerAccount(req.body);
    const result = await prisma.$transaction(async tx => {
      const business = await tx.business.create({ data });
      const user = await tx.user.create({ data: { ...owner, businessId: business.id }, select: { id: true, name: true, email: true } });
      await tx.business.update({ where: { id: business.id }, data: { ownerId: user.id } });
      return { business, user };
    });
    await seedRoles(result.business.id);
    await audit(req, "system.business.create", result.business.id, `${data.name} created with owner ${owner.email}.`);
    send(res, { business: result.business, emailStatus: await sendNotice(result.user, false) }, 201);
  });

  router.post("/system/businesses/:businessId", async (req, res) => {
    only(req);
    const business = await prisma.business.findUnique({ where: { id: req.params.businessId } });
    ensure(business, "Business not found.", 404);
    const status = req.body.status === "Suspended" ? "Suspended" : "Active";
    const saved = await prisma.business.update({ where: { id: business.id }, data: { ...details(req.body), status } });
    if (status !== business.status) await audit(req, "system.business.status", business.id, `${saved.name} is now ${status.toLowerCase()}.`);
    send(res, saved);
  });

  router.post("/system/businesses/:businessId/owners", async (req, res) => {
    only(req);
    const business = await prisma.business.findUnique({ where: { id: req.params.businessId } });
    ensure(business, "Business not found.", 404);
    const user = await prisma.user.create({ data: { ...await ownerAccount(req.body), businessId: business.id }, select: { id: true, name: true, email: true } });
    await audit(req, "system.owner.create", user.id, `${user.email} added as owner of ${business.name}.`);
    send(res, { user, emailStatus: await sendNotice(user, false) }, 201);
  });

  async function findOwner(id) {
    const owner = await prisma.user.findFirst({ where: { id, activeRole: "Admin" } });
    ensure(owner, "Owner not found.", 404);
    return owner;
  }

  router.post("/system/owners/:userId/password", async (req, res) => {
    only(req);
    const owner = await findOwner(req.params.userId);
    const problem = passwordProblem(req.body.password, owner.email);
    ensure(!problem, problem);
    await prisma.user.update({ where: { id: owner.id }, data: { password: await bcrypt.hash(req.body.password, bcryptRounds), passwordVersion: { increment: 1 },
      status: "Active", inviteToken: null, inviteTokenExpiry: null, pinHash: null, loginAttempts: 0, lockedUntil: null } });
    await prisma.refreshToken.updateMany({ where: { userId: owner.id }, data: { revoked: true } });
    await audit(req, "system.owner.password", owner.id, "System admin reset the owner password.");
    send(res, { emailStatus: await sendNotice(owner, true) });
  });

  router.post("/system/owners/:userId", async (req, res) => {
    only(req);
    const owner = await findOwner(req.params.userId);
    const status = req.body.status === "Inactive" ? "Inactive" : "Active";
    if (status === "Inactive") {
      const others = await prisma.user.count({ where: { businessId: owner.businessId, activeRole: "Admin", status: "Active", id: { not: owner.id } } });
      ensure(others > 0, "A business needs at least one active owner. Add another owner first.", 409);
    }
    const saved = await prisma.user.update({ where: { id: owner.id }, data: { name: text(req.body.name ?? owner.name, "Owner name"), status,
      ...(status !== owner.status ? { passwordVersion: { increment: 1 } } : {}) }, select: ownerFields });
    if (status === "Inactive") await prisma.refreshToken.updateMany({ where: { userId: owner.id }, data: { revoked: true } });
    await audit(req, "system.owner.update", owner.id, `${saved.email}: ${status}.`);
    send(res, saved);
  });
}

module.exports = { registerSystem };

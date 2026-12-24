"use strict";
const bcrypt = require("bcryptjs");
const { passwordProblem } = require("../src/utils/passwordPolicy");

async function syncSystemAdmin(prisma, env = process.env) {
  const email = (env.SYSTEM_ADMIN_EMAIL ?? env.STATION_ADMIN_EMAIL)?.trim().toLowerCase();
  const password = env.SYSTEM_ADMIN_PASSWORD ?? env.STATION_ADMIN_PASSWORD;
  const name = (env.SYSTEM_ADMIN_NAME ?? env.STATION_ADMIN_NAME)?.trim() || "System Administrator";
  if (!email && !password) return "No SYSTEM_ADMIN_EMAIL in .env, so no system admin was set.";
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 190 || name.length > 120) throw new Error("Set a valid SYSTEM_ADMIN_EMAIL and a SYSTEM_ADMIN_NAME of at most 120 characters.");
  const problem = passwordProblem(password, email);
  if (problem) throw new Error(`SYSTEM_ADMIN_PASSWORD: ${problem}`);
  return prisma.$transaction(async tx => {
    const existing = await tx.user.findUnique({ where: { email } });
    if (!existing) {
      await tx.user.create({ data: { name, email, password: await bcrypt.hash(password, 12), activeRole: "SystemAdmin", status: "Active" } });
      return `System admin ${email} created.`;
    }
    const promote = existing.activeRole !== "SystemAdmin";
    const samePassword = !!existing.password && await bcrypt.compare(password, existing.password);
    if (!promote && samePassword && existing.status === "Active") return `System admin ${email} is up to date.`;
    if (promote) await tx.business.updateMany({ where: { ownerId: existing.id }, data: { ownerId: null } });
    await tx.user.update({ where: { id: existing.id }, data: {
      ...(promote ? { activeRole: "SystemAdmin", businessId: null, roleId: null, homeLocation: null, allStations: false } : {}),
      ...(samePassword ? {} : { password: await bcrypt.hash(password, 12) }),
      status: "Active", loginAttempts: 0, lockedUntil: null, passwordVersion: { increment: 1 },
    } });
    await tx.auditLog.create({ data: { userId: existing.id, action: "system.admin.sync", subject: existing.id,
      detail: promote ? `Made ${email} the system admin from .env (was ${existing.activeRole}).` : `Updated the system admin ${email} from .env.` } });
    return promote ? `${email} is now the system admin (was ${existing.activeRole}). Add an owner for its old business from the Businesses page.` : `System admin ${email} updated from .env.`;
  });
}

module.exports = { syncSystemAdmin };

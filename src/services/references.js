"use strict";

const kenyaDay = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Nairobi" }).format(new Date()).replaceAll("-", "");

async function nextReference(tx, model, where, prefix, { field = "reference", dated = true } = {}) {
  const stem = dated ? `${prefix}-${kenyaDay()}-` : `${prefix}-`;
  const taken = await tx[model].count({ where: { ...where, [field]: { startsWith: stem } } });
  for (let number = taken + 1; ; number++) {
    const reference = stem + String(number).padStart(dated ? 3 : 4, "0");
    if (!await tx[model].findFirst({ where: { ...where, [field]: reference }, select: { id: true } })) return reference;
  }
}

module.exports = { nextReference };

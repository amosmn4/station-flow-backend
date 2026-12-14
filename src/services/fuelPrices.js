"use strict";

function createPriceService({ requireCondition: ensure, text, amount, fuelTypes }) {
  async function current(db, stationId) {
    const rows = await Promise.all(fuelTypes.map(fuelType => db.fuelPrice.findFirst({
      where: { stationId, fuelType }, orderBy: [{ effectiveFrom: "desc" }, { id: "desc" }],
      include: { operator: { select: { name: true } } },
    })));
    return rows.filter(Boolean).map(({ operator, ...row }) => ({ ...row, setByName: operator.name }));
  }

  async function priceMap(db, stationId) {
    return Object.fromEntries((await current(db, stationId)).map(row => [row.fuelType, { price: row.price, discount: row.discount }]));
  }

  function register(router, { prisma, stationWrite, send }) {
    router.get("/stations/:stationId/fuel-prices", async (req, res) => {
      const stationId = req.station.id;
      const history = await prisma.fuelPrice.findMany({ where: { stationId }, orderBy: [{ effectiveFrom: "desc" }, { id: "desc" }], take: 100,
        include: { operator: { select: { name: true } } } });
      send(res, { current: await current(prisma, stationId),
        history: history.map(({ operator, ...row }) => ({ ...row, setByName: operator.name })) });
    });

    router.post("/stations/:stationId/fuel-prices", async (req, res) => {
      const pick = value => value && typeof value === "object" ? value : {};
      const given = pick(req.body.prices);
      const off = pick(req.body.discounts);
      const entries = fuelTypes.filter(type => given[type] !== undefined && given[type] !== "").map(type => {
        const price = amount(given[type], `${type} price per litre (KES)`);
        const discount = off[type] === undefined || off[type] === "" ? 0 : amount(off[type], `${type} discount per litre (KES)`);
        ensure(price > 0, `${type} price must be greater than zero.`);
        ensure(discount >= 0 && discount < price, `${type} discount must be less than its price.`);
        return [type, price, discount];
      });
      ensure(entries.length, "Enter at least one fuel price.");
      const note = req.body.note ? text(req.body.note, "Note", 190) : null;
      const saved = await stationWrite(req, async (tx, stationId) => {
        const before = await priceMap(tx, stationId);
        const changed = entries.filter(([type, price, discount]) => before[type]?.price !== price || before[type]?.discount !== discount);
        for (const [fuelType, price, discount] of changed) {
          await tx.fuelPrice.create({ data: { stationId, fuelType, price, discount, setBy: req.operator.id, note } });
        }
        if (changed.length) await tx.auditLog.create({ data: { userId: req.operator.id, action: "station.fuel-price.set", subject: stationId,
          detail: changed.map(([type, price, discount]) => `${type} ${(price / 100).toFixed(2)}${discount ? ` less ${(discount / 100).toFixed(2)}` : ""}`).join(", ") } });
        return { changed: changed.length, current: await current(tx, stationId) };
      });
      send(res, saved, 201);
    });
  }

  return { current, priceMap, register };
}

module.exports = { createPriceService };

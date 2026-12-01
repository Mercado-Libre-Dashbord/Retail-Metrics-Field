import { describe, it, expect, beforeAll, afterAll, vi, afterEach } from "vitest";
import { nanoid } from "nanoid";

// Más escenarios del dólar por día contra Postgres real: bordes de fecha y
// zona horaria, el recálculo completo de cada sync, aislamiento entre cuentas,
// la descarga del blue y la migración corrida dos veces.
const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL || "postgres://app_user:app_user_local_test_pw@localhost:5432/ml_dashboard_test";

describe("dólar por día: escenarios (Postgres real)", () => {
  beforeAll(() => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
  });
  afterAll(async () => {
    const { closeDb } = await import("@/db/client");
    await closeDb();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function account(name = "Cuenta dólar") {
    const { withScope } = await import("@/db/client");
    const { createAccount } = await import("@/db/accounts");
    return withScope({ isAdmin: true }, (c) => createAccount(c, name, `dolar.${nanoid(6)}@example.com`));
  }
  async function sale(c: any, accountId: string, orderId: string, date: string, productId = "MLA1", status = "paid") {
    await c.query(`INSERT INTO orders (account_id, id, date_created, status) VALUES ($1, $2, $3, $4)`, [accountId, orderId, date, status]);
    await c.query(
      `INSERT INTO order_items (account_id, order_id, product_id, unit_price, quantity, ml_commission, shipping_cost, ads_cost_allocated, cost_applied, tax_applied, iva_applied, net_profit)
       VALUES ($1, $2, $3, 100000, 2, 0, 0, 0, NULL, 0, 0, 0)`,
      [accountId, orderId, productId]
    );
  }
  async function product(c: any, accountId: string, id = "MLA1") {
    await c.query(`INSERT INTO products (account_id, id, title, current_price, stock, updated_at) VALUES ($1, $2, $2, 100000, 3, now())`, [accountId, id]);
  }
  async function rate(c: any, day: string, value: number) {
    await c.query(`INSERT INTO fx_rates (day, rate) VALUES ($1, $2) ON CONFLICT (day) DO UPDATE SET rate = excluded.rate`, [day, value]);
  }
  async function costOf(c: any, accountId: string, orderId: string) {
    const r = await c.query(`SELECT cost_applied FROM order_items WHERE account_id = $1 AND order_id = $2`, [accountId, orderId]);
    return Number(r.rows[0].cost_applied);
  }

  it("el recálculo completo de cada sync aplica el dólar del día, por cantidad de unidades", async () => {
    const { recalculate } = await import("./sync-service");
    const { withScope } = await import("@/db/client");
    const a = await account();
    await withScope({ accountId: a.id }, async (c) => {
      await product(c, a.id);
      await rate(c, "2026-11-26", 1500);
      await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1,'MLA1',9000,'2026-10-01',900,'USD',10)`, [a.id]);
      await sale(c, a.id, "O1", "2026-11-26T15:00:00Z");
      const r = await recalculate(c, a.id, true, 0, false);
      expect(r.done).toBe(true);
      expect(await costOf(c, a.id, "O1")).toBe(15000); // costo por unidad
      const p = await c.query(`SELECT net_profit FROM order_items WHERE account_id=$1`, [a.id]);
      expect(Number(p.rows[0].net_profit)).toBe(200000 - 2 * 15000); // 2 unidades
    });
  });

  it("zona horaria: una venta a las 01:00 UTC del 1/12 cuenta como 30/11 (noviembre)", async () => {
    const { recalculateProduct } = await import("./sync-service");
    const { withScope } = await import("@/db/client");
    const a = await account();
    await withScope({ accountId: a.id }, async (c) => {
      await product(c, a.id);
      await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1,'MLA1',9000,'2026-10-01',900,'USD',10)`, [a.id]);
      await c.query(`INSERT INTO fx_overrides (account_id, month, rate) VALUES ($1,'2026-11-01',1621.5)`, [a.id]);
      await rate(c, "2026-12-01", 1700);
      await sale(c, a.id, "NOCHE", "2026-12-01T01:00:00Z"); // 22:00 del 30/11 en Argentina
      await sale(c, a.id, "DIA", "2026-12-01T12:00:00Z"); // 09:00 del 1/12
      await recalculateProduct(c, a.id, "MLA1", true, 0, false);
      expect(await costOf(c, a.id, "NOCHE")).toBe(16215);
      expect(await costOf(c, a.id, "DIA")).toBe(17000);
    });
  });

  it("el dólar fijo de noviembre no toca octubre ni diciembre", async () => {
    const { recalculateProduct } = await import("./sync-service");
    const { withScope } = await import("@/db/client");
    const a = await account();
    await withScope({ accountId: a.id }, async (c) => {
      await product(c, a.id);
      await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1,'MLA1',9000,'2026-09-01',900,'USD',10)`, [a.id]);
      await rate(c, "2026-10-30", 1400);
      await rate(c, "2026-12-02", 1700);
      await c.query(`INSERT INTO fx_overrides (account_id, month, rate) VALUES ($1,'2026-11-01',1621.5)`, [a.id]);
      await sale(c, a.id, "OCT", "2026-10-31T15:00:00Z");
      await sale(c, a.id, "NOV1", "2026-11-01T15:00:00Z");
      await sale(c, a.id, "NOV30", "2026-11-30T15:00:00Z");
      await sale(c, a.id, "DIC", "2026-12-02T15:00:00Z");
      await recalculateProduct(c, a.id, "MLA1", true, 0, false);
      expect(await costOf(c, a.id, "OCT")).toBe(14000);
      expect(await costOf(c, a.id, "NOV1")).toBe(16215);
      expect(await costOf(c, a.id, "NOV30")).toBe(16215);
      expect(await costOf(c, a.id, "DIC")).toBe(17000);
    });
  });

  it("un costo en USD recargado más tarde: cada tramo de ventas usa su costo y el dólar de su día", async () => {
    const { recalculateProduct } = await import("./sync-service");
    const { withScope } = await import("@/db/client");
    const a = await account();
    await withScope({ accountId: a.id }, async (c) => {
      await product(c, a.id);
      await rate(c, "2026-11-10", 1500);
      await rate(c, "2026-11-20", 1600);
      await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1,'MLA1',1000,'2026-11-01',100,'USD',10)`, [a.id]);
      await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1,'MLA1',1200,'2026-11-15',100,'USD',12)`, [a.id]);
      await sale(c, a.id, "A", "2026-11-10T15:00:00Z");
      await sale(c, a.id, "B", "2026-11-20T15:00:00Z");
      await recalculateProduct(c, a.id, "MLA1", true, 0, false);
      expect(await costOf(c, a.id, "A")).toBe(15000); // USD 10 × 1500
      expect(await costOf(c, a.id, "B")).toBe(19200); // USD 12 × 1600
    });
  });

  it("mezcla en la cuenta: un producto en USD y otro en pesos", async () => {
    const { recalculateProduct } = await import("./sync-service");
    const { withScope } = await import("@/db/client");
    const a = await account();
    await withScope({ accountId: a.id }, async (c) => {
      await product(c, a.id, "USD1");
      await product(c, a.id, "ARS1");
      await rate(c, "2026-11-10", 1500);
      await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1,'USD1',900,'2026-11-01',90,'USD',10)`, [a.id]);
      await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from) VALUES ($1,'ARS1',7000,'2026-11-01')`, [a.id]);
      await sale(c, a.id, "U", "2026-11-10T15:00:00Z", "USD1");
      await sale(c, a.id, "P", "2026-11-10T15:00:00Z", "ARS1");
      await recalculateProduct(c, a.id, "USD1", true, 0, false);
      await recalculateProduct(c, a.id, "ARS1", true, 0, false);
      expect(await costOf(c, a.id, "U")).toBe(15000);
      expect(await costOf(c, a.id, "P")).toBe(7000);
    });
  });

  it("sin ninguna cotización guardada, la venta conserva el costo en pesos", async () => {
    const { recalculateProduct } = await import("./sync-service");
    const { withScope } = await import("@/db/client");
    const a = await account();
    await withScope({ accountId: a.id }, async (c) => {
      await product(c, a.id);
      await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1,'MLA1',9000,'2000-01-01',900,'USD',10)`, [a.id]);
      await sale(c, a.id, "VIEJA", "2000-02-01T15:00:00Z"); // anterior a cualquier cierre guardado
      await recalculateProduct(c, a.id, "MLA1", true, 0, false);
      expect(await costOf(c, a.id, "VIEJA")).toBe(9000);
    });
  });

  it("el dólar fijo de una cuenta no afecta a otra (RLS)", async () => {
    const { withScope } = await import("@/db/client");
    const a = await account("Agus");
    const b = await account("Lucas");
    await withScope({ accountId: a.id }, (c) => c.query(`INSERT INTO fx_overrides (account_id, month, rate) VALUES ($1,'2026-11-01',1621.5)`, [a.id]));
    const seenByB = await withScope({ accountId: b.id }, (c) => c.query(`SELECT * FROM fx_overrides`));
    expect(seenByB.rows).toEqual([]);
    await expect(
      withScope({ accountId: b.id }, (c) => c.query(`INSERT INTO fx_overrides (account_id, month, rate) VALUES ($1,'2026-11-01',1)`, [a.id]))
    ).rejects.toThrow();
    const { loadFx } = await import("./fx");
    expect((await withScope({ accountId: b.id }, (c) => loadFx(c, b.id))).overrides.size).toBe(0);
    expect((await withScope({ accountId: a.id }, (c) => loadFx(c, a.id))).overrides.get("2026-11")).toBe(1621.5);
  });

  it("recalcular un producto de una cuenta no cambia las ventas de otra", async () => {
    const { recalculateProduct } = await import("./sync-service");
    const { withScope } = await import("@/db/client");
    const a = await account("Agus");
    const b = await account("Lucas");
    for (const acc of [a, b]) {
      await withScope({ accountId: acc.id }, async (c) => {
        await product(c, acc.id);
        await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1,'MLA1',9000,'2026-10-01',900,'USD',10)`, [acc.id]);
        await rate(c, "2026-11-10", 1500);
        await sale(c, acc.id, "O1", "2026-11-10T15:00:00Z");
      });
    }
    await withScope({ accountId: a.id }, async (c) => {
      await c.query(`INSERT INTO fx_overrides (account_id, month, rate) VALUES ($1,'2026-11-01',1621.5)`, [a.id]);
      await recalculateProduct(c, a.id, "MLA1", true, 0, false);
    });
    await withScope({ accountId: b.id }, async (c) => {
      await recalculateProduct(c, b.id, "MLA1", true, 0, false);
      expect(await costOf(c, b.id, "O1")).toBe(15000); // Lucas sigue con el dólar del día
    });
    await withScope({ accountId: a.id }, async (c) => expect(await costOf(c, a.id, "O1")).toBe(16215));
  });

  it("refreshFxRates guarda los cierres (venta), agrega el de hoy y no vuelve a pedir si está fresco", async () => {
    const { refreshFxRates } = await import("./fx");
    const { withScope } = await import("@/db/client");
    await withScope({ isAdmin: true }, (c) => c.query(`DELETE FROM fx_rates`));
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("argentinadatos")) {
        return { ok: true, json: async () => [
          { casa: "blue", compra: 1480, venta: 1500, fecha: "2026-11-26" },
          { casa: "blue", compra: 1500, venta: 1520, fecha: "2026-11-27" },
        ] };
      }
      return { ok: true, json: async () => ({ compra: 1600, venta: 1620 }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const now = new Date("2026-11-30T15:00:00Z");
    const written = await withScope({ isAdmin: true }, (c) => refreshFxRates(c, now));
    expect(written).toBe(3); // 2 del historial + hoy desde la cotización en vivo
    const rows = await withScope({ isAdmin: true }, (c) => c.query(`SELECT to_char(day,'YYYY-MM-DD') as day, rate FROM fx_rates ORDER BY day`));
    expect(rows.rows.map((r: any) => [r.day, Number(r.rate)])).toEqual([["2026-11-26", 1500], ["2026-11-27", 1520], ["2026-11-30", 1620]]);
    const calls = fetchMock.mock.calls.length;
    expect(await withScope({ isAdmin: true }, (c) => refreshFxRates(c, now))).toBe(0); // fresco: no consulta
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it("refreshFxRates con la fuente caída no rompe y no borra lo que había", async () => {
    const { refreshFxRates } = await import("./fx");
    const { withScope } = await import("@/db/client");
    await withScope({ isAdmin: true }, async (c) => {
      await c.query(`DELETE FROM fx_rates`);
      await rate(c, "2026-11-27", 1520);
      await c.query(`UPDATE fx_rates SET updated_at = now() - interval '1 day'`);
    });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("sin red")));
    expect(await withScope({ isAdmin: true }, (c) => refreshFxRates(c, new Date("2026-11-30T15:00:00Z")))).toBe(0);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) }));
    expect(await withScope({ isAdmin: true }, (c) => refreshFxRates(c, new Date("2026-11-30T15:00:00Z")))).toBe(0);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ unexpected: "shape" }) }));
    expect(await withScope({ isAdmin: true }, (c) => refreshFxRates(c, new Date("2026-11-30T15:00:00Z")))).toBe(0);
    const rows = await withScope({ isAdmin: true }, (c) => c.query(`SELECT rate FROM fx_rates`));
    expect(rows.rows.map((r: any) => Number(r.rate))).toEqual([1520]);
  });

  it("un cierre ya guardado se actualiza si la fuente lo corrige", async () => {
    const { refreshFxRates } = await import("./fx");
    const { withScope } = await import("@/db/client");
    await withScope({ isAdmin: true }, async (c) => {
      await c.query(`DELETE FROM fx_rates`);
      await rate(c, "2026-11-27", 1500);
      await c.query(`UPDATE fx_rates SET updated_at = now() - interval '1 day'`);
    });
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => (url.includes("argentinadatos") ? [{ fecha: "2026-11-27", venta: 1525 }, { fecha: "2026-11-30", venta: 1540 }] : {}),
    })));
    await withScope({ isAdmin: true }, (c) => refreshFxRates(c, new Date("2026-11-30T15:00:00Z")));
    const rows = await withScope({ isAdmin: true }, (c) => c.query(`SELECT to_char(day,'YYYY-MM-DD') as day, rate FROM fx_rates ORDER BY day`));
    expect(rows.rows.map((r: any) => [r.day, Number(r.rate)])).toEqual([["2026-11-27", 1525], ["2026-11-30", 1540]]);
  });

  it("la migración 030 corrida dos veces no rompe ni duplica, y recupera el USD de costos viejos", async () => {
    const fs = await import("node:fs");
    const { execFileSync } = await import("node:child_process");
    const { withScope } = await import("@/db/client");
    const a = await account();
    await withScope({ accountId: a.id }, async (c) => {
      await product(c, a.id);
      await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency) VALUES ($1,'MLA1',16215,'2026-11-01',1621.5,'USD')`, [a.id]);
      await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency) VALUES ($1,'MLA1',5000,'2026-11-05',NULL,'ARS')`, [a.id]);
      await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency) VALUES ($1,'MLA1',999,'2026-11-06',0,'USD')`, [a.id]);
    });
    const file = "db/postgres/migrations/030-dolar-por-dia.sql";
    expect(fs.existsSync(file)).toBe(true);
    for (let i = 0; i < 2; i++) {
      execFileSync("sudo", ["-u", "postgres", "psql", "-q", "-v", "ON_ERROR_STOP=1", "-d", "ml_dashboard_test", "-f", file], { stdio: "pipe" });
    }
    const rows = await withScope({ accountId: a.id }, (c) => c.query(`SELECT cost, cost_usd FROM product_costs WHERE account_id=$1 ORDER BY valid_from`, [a.id]));
    expect(rows.rows.map((r: any) => (r.cost_usd === null ? null : Number(r.cost_usd)))).toEqual([10, null, null]);
  });
});

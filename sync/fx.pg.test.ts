import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { nanoid } from "nanoid";

// Postgres real: lo que se prueba es que la venta tome el dólar de SU día
// (con el cierre del viernes para el fin de semana) y que un dólar fijo del
// mes lo pise — de punta a punta, desde el costo en USD hasta order_items.
const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL || "postgres://app_user:app_user_local_test_pw@localhost:5432/ml_dashboard_test";

describe("costos en dólares por día (Postgres real)", () => {
  beforeAll(() => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
  });

  afterAll(async () => {
    const { closeDb } = await import("@/db/client");
    await closeDb();
  });

  async function setup() {
    const { withScope } = await import("@/db/client");
    const { createAccount } = await import("@/db/accounts");
    const account = await withScope({ isAdmin: true }, (client) =>
      createAccount(client, "Cuenta dólar", `dolar.${nanoid(6)}@example.com`)
    );
    return { withScope, account };
  }

  async function sale(client: any, accountId: string, orderId: string, date: string) {
    await client.query(`INSERT INTO orders (account_id, id, date_created, status) VALUES ($1, $2, $3, 'paid')`, [accountId, orderId, date]);
    await client.query(
      `INSERT INTO order_items (account_id, order_id, product_id, unit_price, quantity, ml_commission, shipping_cost, ads_cost_allocated, cost_applied, tax_applied, iva_applied, net_profit)
       VALUES ($1, $2, 'MLA1', 100000, 1, 0, 0, 0, NULL, 0, 0, 0)`,
      [accountId, orderId]
    );
  }

  it("cada venta toma el dólar de su día; el finde, el del viernes; el fijo del mes pisa al diario", async () => {
    const { recalculateProduct } = await import("./sync-service");
    const { withScope, account } = await setup();

    const costs = await withScope({ accountId: account.id }, async (client) => {
      await client.query(`INSERT INTO products (account_id, id, title, current_price, stock, updated_at) VALUES ($1, 'MLA1', 'Mochila', 100000, 3, now())`, [account.id]);
      // Cierres de una semana de noviembre de 2026 (viernes 27, lunes 30).
      for (const [day, rate] of [["2026-11-26", 1500], ["2026-11-27", 1520], ["2026-11-30", 1540]] as const) {
        await client.query(`INSERT INTO fx_rates (day, rate) VALUES ($1, $2) ON CONFLICT (day) DO UPDATE SET rate = excluded.rate`, [day, rate]);
      }
      // USD 10 de costo; en pesos quedó $9.000 de cuando se cargó (no se usa).
      await client.query(
        `INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1, 'MLA1', 9000, '2026-10-01', 900, 'USD', 10)`,
        [account.id]
      );
      await sale(client, account.id, "JUE", "2026-11-26T15:00:00Z");
      await sale(client, account.id, "SAB", "2026-11-28T15:00:00Z");
      await sale(client, account.id, "LUN", "2026-11-30T15:00:00Z");

      const read = async () => {
        await recalculateProduct(client, account.id, "MLA1", true, 0, false);
        const r = await client.query(`SELECT order_id, cost_applied, net_profit FROM order_items WHERE account_id = $1 ORDER BY order_id`, [account.id]);
        return Object.fromEntries(r.rows.map((x: any) => [x.order_id, { cost: Number(x.cost_applied), profit: Number(x.net_profit) }]));
      };

      const daily = await read();
      // Un dólar fijo para noviembre pisa a los diarios.
      await client.query(`INSERT INTO fx_overrides (account_id, month, rate) VALUES ($1, '2026-11-01', 1450)`, [account.id]);
      const fixed = await read();
      return { daily, fixed };
    });

    expect(costs.daily.JUE.cost).toBe(15000);
    expect(costs.daily.SAB.cost).toBe(15200); // sábado: cierre del viernes
    expect(costs.daily.LUN.cost).toBe(15400);
    expect(costs.daily.LUN.profit).toBeLessThan(costs.daily.JUE.profit + 1000); // el costo mayor baja la ganancia
    expect(costs.fixed.JUE.cost).toBe(14500);
    expect(costs.fixed.SAB.cost).toBe(14500);
    expect(costs.fixed.LUN.cost).toBe(14500);
  });

  it("un producto cargado en pesos no cambia con el dólar", async () => {
    const { recalculateProduct } = await import("./sync-service");
    const { withScope, account } = await setup();
    const cost = await withScope({ accountId: account.id }, async (client) => {
      await client.query(`INSERT INTO products (account_id, id, title, current_price, stock, updated_at) VALUES ($1, 'MLA1', 'Mochila', 100000, 3, now())`, [account.id]);
      await client.query(`INSERT INTO fx_rates (day, rate) VALUES ('2026-11-27', 1520) ON CONFLICT (day) DO UPDATE SET rate = excluded.rate`);
      await client.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from) VALUES ($1, 'MLA1', 7000, '2026-10-01')`, [account.id]);
      await sale(client, account.id, "O1", "2026-11-27T15:00:00Z");
      await recalculateProduct(client, account.id, "MLA1", true, 0, false);
      const r = await client.query(`SELECT cost_applied FROM order_items WHERE account_id = $1`, [account.id]);
      return Number(r.rows[0].cost_applied);
    });
    expect(cost).toBe(7000);
  });

  it("el chequeo de costos desactualizados no pisa un costo en dólares", async () => {
    const { recalculateProduct, healRecentCostEdits } = await import("./sync-service");
    const { withScope, account } = await setup();
    const healed = await withScope({ accountId: account.id }, async (client) => {
      await client.query(`INSERT INTO products (account_id, id, title, current_price, stock, updated_at) VALUES ($1, 'MLA1', 'Mochila', 100000, 3, now())`, [account.id]);
      await client.query(`INSERT INTO fx_rates (day, rate) VALUES ('2026-11-27', 1520) ON CONFLICT (day) DO UPDATE SET rate = excluded.rate`);
      await client.query(
        `INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1, 'MLA1', 9000, now(), 900, 'USD', 10)`,
        [account.id]
      );
      await sale(client, account.id, "O1", "2026-11-27T15:00:00Z");
      await recalculateProduct(client, account.id, "MLA1", true, 0, false);
      return healRecentCostEdits(client, account.id, true, 0, false);
    });
    expect(healed).toEqual([]);
  });
});

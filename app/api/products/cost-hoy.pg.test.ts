import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { nanoid } from "nanoid";

// Postgres real: la pantalla de Productos tiene que mostrar el costo en pesos
// de un producto cargado en dólares AL DÓLAR DE HOY (el mismo con el que se
// valúan las ventas de hoy), y el margen y el valor en Full tienen que salir
// de ese costo — no del dólar del día en que se cargó.
vi.mock("@/lib/current-account", () => ({ resolveCurrentAccount: vi.fn() }));

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL || "postgres://app_user:app_user_local_test_pw@localhost:5432/ml_dashboard_test";

describe("Productos: costo de hoy para costos en USD (Postgres real)", () => {
  beforeAll(() => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
  });
  afterAll(async () => {
    const { closeDb } = await import("@/db/client");
    await closeDb();
  });
  beforeEach(() => vi.clearAllMocks());

  async function setup() {
    const { withScope } = await import("@/db/client");
    const { createAccount } = await import("@/db/accounts");
    const { resolveCurrentAccount } = await import("@/lib/current-account");
    const account = await withScope({ isAdmin: true }, (c) => createAccount(c, "Cuenta costo hoy", `hoy.${nanoid(6)}@example.com`));
    vi.mocked(resolveCurrentAccount).mockResolvedValue(account as any);
    return { withScope, account };
  }

  const today = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
  const get = async () => {
    const { GET } = await import("./route");
    return (await GET({ nextUrl: new URL("http://x/api/products") } as any)).json();
  };

  it("un producto en USD muestra dólares × dólar de hoy; margen y valor en Full salen de ahí", async () => {
    const { withScope, account } = await setup();
    await withScope({ accountId: account.id }, async (c) => {
      await c.query(
        `INSERT INTO products (account_id, id, title, current_price, stock, updated_at, logistic_type, full_stock_qty, full_stock_unavailable_qty)
         VALUES ($1,'USD1','Proyector',50000,3,now(),'fulfillment',10,0)`,
        [account.id]
      );
      await c.query(`INSERT INTO fx_rates (day, rate) VALUES ($1, 1670) ON CONFLICT (day) DO UPDATE SET rate = excluded.rate`, [today()]);
      // Cargado hace tiempo a $1.575: 14 US$ = $22.050.
      await c.query(
        `INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1,'USD1',22050,'2026-10-01',1575,'USD',14)`,
        [account.id]
      );
    });
    const rows = await get();
    const p = rows.find((r: any) => r.id === "USD1");
    expect(p.currentCost).toBe(23380); // 14 × 1670
    expect(p.currentCostUsd).toBe(14);
    expect(p.costInUsd).toBe(true);
    expect(p.marginPct).toBeCloseTo((50000 - 23380) / 50000, 6);
    expect(p.fullStockValue).toBe(233800);
  });

  it("un producto en pesos no cambia con el dólar", async () => {
    const { withScope, account } = await setup();
    await withScope({ accountId: account.id }, async (c) => {
      await c.query(`INSERT INTO products (account_id, id, title, current_price, stock, updated_at) VALUES ($1,'ARS1','Funda',10000,3,now())`, [account.id]);
      await c.query(`INSERT INTO fx_rates (day, rate) VALUES ($1, 1670) ON CONFLICT (day) DO UPDATE SET rate = excluded.rate`, [today()]);
      await c.query(`INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency) VALUES ($1,'ARS1',4000,'2026-10-01',1575,'ARS')`, [account.id]);
    });
    const p = (await get()).find((r: any) => r.id === "ARS1");
    expect(p.currentCost).toBe(4000);
    expect(p.costInUsd).toBe(false);
    expect(p.currentCostUsd).toBeCloseTo(4000 / 1575, 6); // el de siempre: TC de cuando se cargó
  });

  it("con un dólar fijo para el mes actual, el costo de hoy usa ese valor", async () => {
    const { withScope, account } = await setup();
    await withScope({ accountId: account.id }, async (c) => {
      await c.query(`INSERT INTO products (account_id, id, title, current_price, stock, updated_at) VALUES ($1,'USD2','Cámara',50000,3,now())`, [account.id]);
      await c.query(`INSERT INTO fx_rates (day, rate) VALUES ($1, 1670) ON CONFLICT (day) DO UPDATE SET rate = excluded.rate`, [today()]);
      await c.query(`INSERT INTO fx_overrides (account_id, month, rate) VALUES ($1, date_trunc('month', $2::date), 1621.5)`, [account.id, today()]);
      await c.query(
        `INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1,'USD2',16215,'2026-10-01',1621.5,'USD',10)`,
        [account.id]
      );
    });
    expect((await get()).find((r: any) => r.id === "USD2").currentCost).toBe(16215);
  });

  it("sin ninguna cotización guardada, conserva el costo en pesos guardado", async () => {
    const { withScope, account } = await setup();
    await withScope({ accountId: account.id }, async (c) => {
      await c.query(`INSERT INTO products (account_id, id, title, current_price, stock, updated_at) VALUES ($1,'USD3','Cable',9000,3,now())`, [account.id]);
      await c.query(`DELETE FROM fx_rates`);
      await c.query(
        `INSERT INTO product_costs (account_id, product_id, cost, valid_from, exchange_rate, cost_currency, cost_usd) VALUES ($1,'USD3',3000,'2026-10-01',1000,'USD',3)`,
        [account.id]
      );
    });
    const p = (await get()).find((r: any) => r.id === "USD3");
    expect(p.currentCost).toBe(3000);
    expect(p.currentCostUsd).toBe(3);
  });

  it("guardar un producto en USD sin tocar nada lo deja en USD con el mismo valor exacto", async () => {
    const { PATCH } = await import("./route");
    const { withScope, account } = await setup();
    await withScope({ accountId: account.id }, async (c) => {
      await c.query(`INSERT INTO products (account_id, id, title, current_price, stock, updated_at) VALUES ($1,'USD4','Lente',50000,3,now())`, [account.id]);
    });
    // Lo que manda la pantalla al apretar Guardar sin cambios (ver saveCost).
    const res = await PATCH({ json: async () => ({ productId: "USD4", cost: 23380, exchangeRate: 1670, costCurrency: "USD", costUsd: 14, replaceHistory: true }) } as any);
    expect(res.status).toBe(200);
    const row = await withScope({ accountId: account.id }, (c) => c.query(`SELECT cost, cost_usd, cost_currency FROM product_costs WHERE account_id=$1`, [account.id]));
    expect(row.rows.map((r: any) => [Number(r.cost), Number(r.cost_usd), r.cost_currency])).toEqual([[23380, 14, "USD"]]);
  });
});

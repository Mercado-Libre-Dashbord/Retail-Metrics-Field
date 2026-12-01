import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/db/client", () => ({ withScope: vi.fn() }));
vi.mock("@/lib/current-account", () => ({ resolveCurrentAccount: vi.fn() }));
vi.mock("@/sync/fx", () => ({ refreshFxRates: vi.fn().mockResolvedValue(0) }));
vi.mock("@/sync/sync-service", () => ({ recalculateProduct: vi.fn().mockResolvedValue(3) }));

import { GET, PUT } from "./route";
import { withScope } from "@/db/client";
import { resolveCurrentAccount } from "@/lib/current-account";
import { resetColumnCache } from "@/db/schema-capabilities";
import { recalculateProduct } from "@/sync/sync-service";

const account = { id: "acc1", name: "Cuenta", ownerEmail: "a@example.com", mlSellerId: "S1", otherTaxRate: 0, taxCondition: "responsable_inscripto" as const, taxConditionConfirmed: true, createdAt: "2026-01-01" };

const ALL_COLUMNS = [
  { table_name: "fx_overrides", column_name: "month" },
  { table_name: "fx_rates", column_name: "day" },
  { table_name: "product_costs", column_name: "cost_usd" },
  { table_name: "order_items", column_name: "iva_applied" },
];

function db(columns = ALL_COLUMNS, extra: (sql: string) => unknown = () => undefined) {
  const query = vi.fn().mockImplementation(async (sql: string) => {
    if (sql.includes("information_schema.columns")) return { rows: columns };
    const custom = extra(sql);
    return custom ?? { rows: [] };
  });
  vi.mocked(withScope).mockImplementation((_ctx: any, fn: any) => fn({ query }));
  return query;
}

const put = (body: unknown) => PUT({ json: async () => body } as any);

describe("/api/fx", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetColumnCache();
    vi.mocked(resolveCurrentAccount).mockResolvedValue(account);
  });

  it("401 sin cuenta activa", async () => {
    vi.mocked(resolveCurrentAccount).mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
    expect((await put({ month: "2026-11", rate: 1621.5 })).status).toBe(401);
  });

  it("GET sin la migración responde available:false en vez de romper", async () => {
    db([]);
    const body = await (await GET()).json();
    expect(body).toEqual({ available: false });
  });

  it("GET devuelve los valores fijos y el último cierre", async () => {
    db(ALL_COLUMNS, (sql) => {
      if (sql.includes("FROM fx_overrides")) return { rows: [{ month: "2026-11", rate: 1621.5 }] };
      if (sql.includes("FROM fx_rates")) return { rows: [{ day: "2026-11-27", rate: 1650 }] };
      if (sql.includes("count(DISTINCT product_id)")) return { rows: [{ n: 12 }] };
      return undefined;
    });
    const body = await (await GET()).json();
    expect(body.available).toBe(true);
    expect(body.overrides).toEqual([{ month: "2026-11", rate: 1621.5 }]);
    expect(body.latest).toEqual({ day: "2026-11-27", rate: 1650 });
    expect(body.usdProducts).toBe(12);
  });

  const invalid: unknown[] = [
    { month: "noviembre", rate: 1600 },
    { month: "2026-13", rate: 1600 },
    { rate: 1600 },
    { month: "2026-11", rate: 0 },
    { month: "2026-11", rate: -5 },
    { month: "2026-11", rate: "1600" },
    { month: "2026-11" },
    { month: "2026-11", rate: 1e9 },
  ];

  it.each(invalid.map((b) => [JSON.stringify(b), b] as [string, unknown]))("PUT rechaza una entrada inválida: %s", async (_label, body) => {
    const query = db();
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it("PUT acepta rate null (sacar el valor fijo) aunque venga con campos de más", async () => {
    db();
    expect((await put({ month: "2026-11", rate: null, extra: 1 })).status).toBe(200);
  });

  it("PUT guarda el valor fijo del mes y recalcula los productos en USD", async () => {
    const query = db(ALL_COLUMNS, (sql) => (sql.includes("DISTINCT product_id") ? { rows: [{ productid: "A" }, { productid: "B" }] } : undefined));
    const res = await put({ month: "2026-11", rate: 1621.5 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, recalculated: 2, pending: 0 });
    const insert = query.mock.calls.find((c) => String(c[0]).includes("INSERT INTO fx_overrides"));
    expect(insert?.[1]).toEqual(["acc1", "2026-11-01", 1621.5]);
    expect(recalculateProduct).toHaveBeenCalledTimes(2);
  });

  it("PUT con rate null saca el valor fijo del mes", async () => {
    const query = db();
    expect((await put({ month: "2026-11", rate: null })).status).toBe(200);
    const del = query.mock.calls.find((c) => String(c[0]).includes("DELETE FROM fx_overrides"));
    expect(del?.[1]).toEqual(["acc1", "2026-11-01"]);
  });

  it("PUT sin la migración responde 503 con el nombre del archivo", async () => {
    db([]);
    const res = await put({ month: "2026-11", rate: 1621.5 });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toContain("030-dolar-por-dia.sql");
  });

  it("PUT solo toca la cuenta activa", async () => {
    const query = db();
    await put({ month: "2026-11", rate: 1600 });
    for (const call of query.mock.calls) {
      if (String(call[0]).includes("fx_overrides")) expect(call[1]?.[0]).toBe("acc1");
    }
    expect(vi.mocked(withScope).mock.calls.every((c) => (c[0] as any).accountId === "acc1")).toBe(true);
  });
});

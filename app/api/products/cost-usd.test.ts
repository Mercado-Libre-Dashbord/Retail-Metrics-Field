import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/db/client", () => ({ withScope: vi.fn() }));
vi.mock("@/lib/current-account", () => ({ resolveCurrentAccount: vi.fn() }));
vi.mock("@/sync/sync-service", () => ({ recalculateProduct: vi.fn().mockResolvedValue(0) }));

import { PATCH } from "./route";
import { withScope } from "@/db/client";
import { resolveCurrentAccount } from "@/lib/current-account";
import { resetColumnCache } from "@/db/schema-capabilities";

const account = { id: "acc1", name: "Cuenta", ownerEmail: "a@example.com", mlSellerId: "S1", otherTaxRate: 0, taxCondition: "responsable_inscripto" as const, taxConditionConfirmed: true, createdAt: "2026-01-01" };

function db(columns: { table_name: string; column_name: string }[]) {
  const query = vi.fn().mockImplementation(async (sql: string) => (sql.includes("information_schema.columns") ? { rows: columns } : { rows: [] }));
  vi.mocked(withScope).mockImplementation((_c: any, fn: any) => fn({ query }));
  return query;
}
const patch = (body: unknown) => PATCH({ json: async () => body } as any);
const insertCall = (q: ReturnType<typeof db>) => q.mock.calls.find((c) => String(c[0]).includes("INSERT INTO product_costs"));

const FX = [
  { table_name: "product_costs", column_name: "exchange_rate" },
  { table_name: "product_costs", column_name: "cost_usd" },
];

describe("PATCH /api/products: guarda el costo en USD", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetColumnCache();
    vi.mocked(resolveCurrentAccount).mockResolvedValue(account);
  });

  it("un costo en dólares guarda también el valor en USD (pesos ÷ tipo de cambio)", async () => {
    const q = db(FX);
    await patch({ productId: "MLA1", cost: 16215, exchangeRate: 1621.5, costCurrency: "USD" });
    const call = insertCall(q)!;
    expect(String(call[0])).toContain("cost_usd");
    expect(call[1]).toEqual(["acc1", "MLA1", 16215, expect.any(String), 1621.5, "USD", 10]);
  });

  it("redondea el USD a 4 decimales sin arrastrar error de punto flotante", async () => {
    const q = db(FX);
    // USD 7,35 a 1621,5 = 11918,03 (en pesos, a centavos)
    await patch({ productId: "MLA1", cost: 11918.03, exchangeRate: 1621.5, costCurrency: "USD" });
    expect(insertCall(q)![1][6]).toBeCloseTo(7.35, 3);
  });

  it("un costo en pesos deja cost_usd en null", async () => {
    const q = db(FX);
    await patch({ productId: "MLA1", cost: 5000, exchangeRate: 1621.5, costCurrency: "ARS" });
    expect(insertCall(q)![1][6]).toBeNull();
    const q2 = db(FX);
    await patch({ productId: "MLA1", cost: 5000 });
    expect(insertCall(q2)![1][6]).toBeNull();
  });

  it("en dólares pero sin tipo de cambio no inventa un valor en USD", async () => {
    const q = db(FX);
    await patch({ productId: "MLA1", cost: 5000, costCurrency: "USD" });
    expect(insertCall(q)![1][6]).toBeNull();
  });

  it("sin la migración 030 sigue guardando como antes", async () => {
    const q = db([{ table_name: "product_costs", column_name: "exchange_rate" }]);
    const res = await patch({ productId: "MLA1", cost: 16215, exchangeRate: 1621.5, costCurrency: "USD" });
    expect(res.status).toBe(200);
    expect(String(insertCall(q)![0])).not.toContain("cost_usd");
  });

  it("sin la migración 019 tampoco rompe", async () => {
    const q = db([]);
    expect((await patch({ productId: "MLA1", cost: 100 })).status).toBe(200);
    expect(insertCall(q)).toBeTruthy();
  });
});

describe("PATCH /api/products: costUsd exacto", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetColumnCache();
    vi.mocked(resolveCurrentAccount).mockResolvedValue(account);
  });

  it("con costUsd y moneda USD guarda ese valor, sin pasar por el tipo de cambio", async () => {
    const q = db(FX);
    await patch({ productId: "MLA1", cost: 23380, exchangeRate: 1700, costCurrency: "USD", costUsd: 14 });
    expect(insertCall(q)![1][6]).toBe(14);
  });

  it("costUsd se ignora si la moneda es pesos", async () => {
    const q = db(FX);
    await patch({ productId: "MLA1", cost: 5000, exchangeRate: 1700, costCurrency: "ARS", costUsd: 14 });
    expect(insertCall(q)![1][6]).toBeNull();
  });

  it.each([[0], [-3], ["14"], [Number.NaN]])("rechaza un costUsd inválido: %s", async (bad) => {
    const q = db(FX);
    const res = await patch({ productId: "MLA1", cost: 5000, costCurrency: "USD", costUsd: bad });
    expect(res.status).toBe(400);
    expect(insertCall(q)).toBeUndefined();
  });
});

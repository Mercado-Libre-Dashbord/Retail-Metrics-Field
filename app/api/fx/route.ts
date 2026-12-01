import { NextRequest, NextResponse } from "next/server";
import { withScope } from "@/db/client";
import { hasColumn } from "@/db/schema-capabilities";
import { appliesIva } from "@/db/accounts";
import { resolveCurrentAccount } from "@/lib/current-account";
import { refreshFxRates } from "@/sync/fx";
import { recalculateProduct } from "@/sync/sync-service";

export const runtime = "nodejs";

/** Presupuesto para recalcular al guardar: lo que no entre se completa en el próximo sync. */
const RECALC_BUDGET_MS = 8000;

/**
 * Dólar para los costos cargados en USD: el último cierre guardado y los
 * valores fijos por mes de la cuenta. Ver sync/fx.ts.
 */
export async function GET() {
  const account = await resolveCurrentAccount();
  if (!account) return NextResponse.json({ error: "No autorizado" }, { status: 401 });

  const data = await withScope({ accountId: account.id }, async (client) => {
    if (!(await hasColumn(client, "fx_overrides", "month")) || !(await hasColumn(client, "fx_rates", "day"))) {
      return { available: false as const };
    }
    await refreshFxRates(client);
    const overrides = await client.query<{ month: string; rate: number }>(
      `SELECT to_char(month, 'YYYY-MM') as month, rate FROM fx_overrides WHERE account_id = $1 ORDER BY month DESC`,
      [account.id]
    );
    const latest = await client.query<{ day: string; rate: number }>(
      `SELECT to_char(day, 'YYYY-MM-DD') as day, rate FROM fx_rates ORDER BY day DESC LIMIT 1`
    );
    const usd = (await hasColumn(client, "product_costs", "cost_usd"))
      ? await client.query<{ n: number }>(
          `SELECT count(DISTINCT product_id)::int as n FROM product_costs WHERE account_id = $1 AND cost_usd IS NOT NULL`,
          [account.id]
        )
      : { rows: [{ n: 0 }] };
    return {
      available: true as const,
      overrides: overrides.rows.map((r) => ({ month: r.month, rate: Number(r.rate) })),
      latest: latest.rows[0] ? { day: latest.rows[0].day, rate: Number(latest.rows[0].rate) } : null,
      usdProducts: Number(usd.rows[0]?.n ?? 0),
    };
  });
  return NextResponse.json(data);
}

/** Fija (o, con rate null, saca) el dólar de un mes: { month: "2026-11", rate: 1450 }. */
export async function PUT(request: NextRequest) {
  const account = await resolveCurrentAccount();
  if (!account) return NextResponse.json({ error: "No autorizado" }, { status: 401 });

  const body = (await request.json().catch(() => ({}))) as { month?: unknown; rate?: unknown };
  if (typeof body.month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(body.month)) {
    return NextResponse.json({ error: "month tiene que ser AAAA-MM, por ejemplo 2026-11." }, { status: 400 });
  }
  const rate = body.rate;
  if (rate !== null && (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0 || rate > 1_000_000)) {
    return NextResponse.json({ error: "rate tiene que ser un número mayor a 0, o null para sacar el valor fijo." }, { status: 400 });
  }
  const month = body.month;

  const result = await withScope({ accountId: account.id }, async (client) => {
    if (!(await hasColumn(client, "fx_overrides", "month"))) return { missing: true as const };
    if (rate === null) {
      await client.query(`DELETE FROM fx_overrides WHERE account_id = $1 AND month = $2::date`, [account.id, `${month}-01`]);
    } else {
      await client.query(
        `INSERT INTO fx_overrides (account_id, month, rate, updated_at) VALUES ($1, $2::date, $3, now())
         ON CONFLICT (account_id, month) DO UPDATE SET rate = excluded.rate, updated_at = now()`,
        [account.id, `${month}-01`, rate]
      );
    }
    // Se aplica ya mismo a las ventas de los productos cargados en dólares.
    if (!(await hasColumn(client, "product_costs", "cost_usd"))) return { missing: false as const, recalculated: 0, pending: 0 };
    const ids = (
      await client.query<{ productid: string }>(
        `SELECT DISTINCT product_id as productId FROM product_costs WHERE account_id = $1 AND cost_usd IS NOT NULL`,
        [account.id]
      )
    ).rows.map((r) => r.productid);
    const hasIva = await hasColumn(client, "order_items", "iva_applied");
    const deadline = Date.now() + RECALC_BUDGET_MS;
    let recalculated = 0;
    for (const id of ids) {
      if (Date.now() > deadline) break;
      await recalculateProduct(client, account.id, id, hasIva, account.otherTaxRate, appliesIva(account.taxCondition));
      recalculated++;
    }
    return { missing: false as const, recalculated, pending: ids.length - recalculated };
  });

  if (result.missing) {
    return NextResponse.json({ error: "Falta correr la migración db/postgres/migrations/030-dolar-por-dia.sql." }, { status: 503 });
  }
  return NextResponse.json({ ok: true, recalculated: result.recalculated, pending: result.pending });
}

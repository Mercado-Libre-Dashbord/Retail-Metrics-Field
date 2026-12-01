import type { QueryExecutor } from "@/db/client";
import { hasColumn } from "@/db/schema-capabilities";

/**
 * Dólar para los costos cargados en USD.
 *
 * Cada venta toma el costo en dólares del producto y lo multiplica por el
 * dólar de SU día. Orden de prioridad:
 *   1. Un valor fijo para el mes (lo carga el vendedor: sirve para cerrar un
 *      mes con un promedio mientras no hay cotización diaria).
 *   2. El cierre del dólar blue (punta venta) de ese día; sábados, domingos y
 *      feriados toman el último cierre anterior (el del viernes).
 *   3. Sin ninguna de las dos: el costo en pesos que quedó guardado al cargarlo.
 */
export interface FxContext {
  /** "YYYY-MM" → dólar fijo para todo el mes. */
  overrides: Map<string, number>;
  /** Cierres diarios ordenados por día ascendente. */
  daily: { day: string; rate: number }[];
}

export const EMPTY_FX: FxContext = { overrides: new Map(), daily: [] };

/** Día calendario en Argentina (UTC-3, sin horario de verano) de un instante. */
export function arDay(iso: string | Date): string {
  const t = new Date(iso).getTime();
  return new Date(t - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Dólar que corresponde a un día: el fijo del mes, o el último cierre a esa fecha. */
export function rateForDay(fx: FxContext, day: string): number | null {
  const fixed = fx.overrides.get(day.slice(0, 7));
  if (fixed !== undefined && fixed > 0) return fixed;
  const list = fx.daily;
  if (list.length === 0) return null;
  // Búsqueda binaria del último día <= day.
  let lo = 0;
  let hi = list.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].day <= day) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  // Antes del primer cierre guardado no hay dato: no se inventa uno.
  return found >= 0 ? list[found].rate : null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Costo por unidad en pesos para una venta. Si el costo se cargó en dólares y
 * hay cotización para ese día, es dólares × cotización; si no, el costo en
 * pesos guardado.
 */
export function effectiveCost(
  entry: { cost: number; costUsd?: number | null } | null,
  fx: FxContext,
  orderDate: string | Date
): number | null {
  if (!entry) return null;
  if (entry.costUsd !== null && entry.costUsd !== undefined && entry.costUsd > 0) {
    const rate = rateForDay(fx, arDay(orderDate));
    if (rate !== null) return round2(entry.costUsd * rate);
  }
  return entry.cost;
}

export async function loadFx(db: QueryExecutor, accountId: string): Promise<FxContext> {
  const overrides = new Map<string, number>();
  let daily: { day: string; rate: number }[] = [];
  if (await hasColumn(db, "fx_overrides", "month")) {
    const r = await db.query<{ month: string | Date; rate: number }>(
      `SELECT to_char(month, 'YYYY-MM') as month, rate FROM fx_overrides WHERE account_id = $1`,
      [accountId]
    );
    for (const row of r.rows) overrides.set(String(row.month), Number(row.rate));
  }
  if (await hasColumn(db, "fx_rates", "day")) {
    const r = await db.query<{ day: string }>(`SELECT to_char(day, 'YYYY-MM-DD') as day, rate FROM fx_rates ORDER BY day ASC`);
    daily = (r.rows as unknown as { day: string; rate: number }[]).map((row) => ({ day: row.day, rate: Number(row.rate) }));
  }
  return { overrides, daily };
}

const HISTORY_URL = "https://api.argentinadatos.com/v1/cotizaciones/dolares/blue";
const TODAY_URL = "https://dolarapi.com/v1/dolares/blue";
/** Cuánto historial se mantiene guardado. */
const KEEP_DAYS = 500;
/** No se vuelve a consultar la fuente antes de esto. */
const REFRESH_MS = 3 * 60 * 60 * 1000;

async function fetchJson(url: string): Promise<unknown | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** Convierte lo que devuelve la fuente de historial en cierres por día (punta venta). */
export function parseBlueHistory(data: unknown, sinceDay: string): { day: string; rate: number }[] {
  if (!Array.isArray(data)) return [];
  const out: { day: string; rate: number }[] = [];
  for (const row of data as { fecha?: unknown; venta?: unknown }[]) {
    if (typeof row?.fecha !== "string" || typeof row?.venta !== "number") continue;
    const day = row.fecha.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < sinceDay || !(row.venta > 0)) continue;
    out.push({ day, rate: row.venta });
  }
  return out;
}

/**
 * Trae los cierres diarios del dólar blue y los guarda. Tolerante a todo: sin
 * red, sin la migración o con la fuente caída, no rompe nada (los costos en
 * USD usan el último cierre que haya, o el costo en pesos guardado).
 * Devuelve cuántos días escribió.
 */
export async function refreshFxRates(db: QueryExecutor, now: Date = new Date()): Promise<number> {
  try {
    if (!(await hasColumn(db, "fx_rates", "day"))) return 0;
    const last = await db.query<{ updated: string | Date | null; day: string | null }>(
      `SELECT max(updated_at) as updated, to_char(max(day), 'YYYY-MM-DD') as day FROM fx_rates`
    );
    const lastRow = last.rows[0];
    const today = arDay(now);
    if (lastRow?.updated && lastRow.day && now.getTime() - new Date(lastRow.updated).getTime() < REFRESH_MS && lastRow.day >= today) {
      return 0;
    }
    const since = new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
    const rows = parseBlueHistory(await fetchJson(HISTORY_URL), since);
    // El dato de hoy puede no estar todavía en el historial: se toma de la cotización en vivo.
    if (!rows.some((r) => r.day === today)) {
      const live = (await fetchJson(TODAY_URL)) as { venta?: unknown } | null;
      if (live && typeof live.venta === "number" && live.venta > 0) rows.push({ day: today, rate: live.venta });
    }
    if (rows.length === 0) return 0;
    const CHUNK = 500;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const part = rows.slice(i, i + CHUNK);
      const values: unknown[] = [];
      const ph = part.map((r, idx) => {
        values.push(r.day, r.rate);
        return `($${idx * 2 + 1}::date, $${idx * 2 + 2}::double precision, 'blue_venta', now())`;
      });
      await db.query(
        `INSERT INTO fx_rates (day, rate, source, updated_at) VALUES ${ph.join(", ")}
         ON CONFLICT (day) DO UPDATE SET rate = excluded.rate, source = excluded.source, updated_at = now()`,
        values
      );
    }
    return rows.length;
  } catch (err) {
    console.error("No se pudo actualizar el dólar blue, se sigue con lo que hay:", (err as Error).message);
    return 0;
  }
}

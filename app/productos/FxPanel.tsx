"use client";

import { useEffect, useState } from "react";

interface FxState {
  available: boolean;
  overrides?: { month: string; rate: number }[];
  latest?: { day: string; rate: number } | null;
  usdProducts?: number;
}

const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

function monthLabel(m: string): string {
  const [y, mm] = m.split("-");
  return `${MONTHS[Number(mm) - 1]} ${y}`;
}

function currentMonth(): string {
  return new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 7);
}

/**
 * Dólar de los costos cargados en USD. Por defecto cada venta usa el dólar
 * blue de su día; acá se puede fijar un valor para un mes entero (por ejemplo
 * un promedio para cerrar el mes).
 */
export default function FxPanel({ onChanged }: { onChanged?: () => void }) {
  const [state, setState] = useState<FxState | null>(null);
  const [month, setMonth] = useState(currentMonth());
  const [rate, setRate] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function load() {
    try {
      const r = await fetch("/api/fx");
      if (r.ok) setState(await r.json());
    } catch {
      // Sin red: el panel simplemente no aparece.
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function save(targetMonth: string, value: number | null) {
    setBusy(true);
    setMessage(null);
    try {
      const r = await fetch("/api/fx", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ month: targetMonth, rate: value }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        setMessage(data.error ?? "No se pudo guardar.");
      } else {
        setMessage(
          data.pending > 0
            ? `Guardado. Faltan recalcular ${data.pending} productos: se completan en la próxima sincronización.`
            : value === null
              ? "Listo: ese mes vuelve a usar el dólar blue de cada día."
              : "Guardado y aplicado a las ventas del mes."
        );
        setRate("");
        await load();
        onChanged?.();
      }
    } finally {
      setBusy(false);
    }
  }

  if (!state?.available) return null;
  const parsed = Number(rate.replace(",", "."));
  const valid = rate.trim() !== "" && Number.isFinite(parsed) && parsed > 0;

  return (
    <div className="card" style={{ marginBottom: "var(--space-4)" }}>
      <h2 className="section-title">Dólar para los costos en USD</h2>
      <p className="field-hint">
        Cada venta de un producto cargado en dólares usa el <strong>dólar blue (venta) de su día</strong>; sábados, domingos y feriados
        toman el último cierre.
        {state.latest ? ` Último cierre guardado: $${state.latest.rate.toLocaleString("es-AR")} (${state.latest.day}).` : " Todavía no hay cierres guardados."}
        {state.usdProducts !== undefined ? ` Productos cargados en USD: ${state.usdProducts}.` : ""}
      </p>
      <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", flexWrap: "wrap", marginBottom: "var(--space-2)" }}>
        <label htmlFor="fx-month" className="field-hint" style={{ margin: 0 }}>
          Fijar un dólar para el mes
        </label>
        <input id="fx-month" type="month" value={month} onChange={(e) => setMonth(e.target.value)} style={{ padding: "6px 8px" }} />
        <input
          type="number"
          min="0"
          step="0.01"
          inputMode="decimal"
          placeholder="Ej: 1450"
          aria-label="Dólar fijo del mes"
          value={rate}
          onChange={(e) => setRate(e.target.value)}
          style={{ width: 100, padding: "6px 8px" }}
        />
        <button type="button" className="btn" disabled={busy || !valid} onClick={() => save(month, parsed)}>
          {busy ? "Guardando…" : "Fijar"}
        </button>
      </div>
      {state.overrides && state.overrides.length > 0 ? (
        <ul style={{ margin: 0, paddingLeft: "var(--space-4)" }}>
          {state.overrides.map((o) => (
            <li key={o.month}>
              {monthLabel(o.month)}: dólar fijo ${o.rate.toLocaleString("es-AR")}{" "}
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => save(o.month, null)}>
                Sacar
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {message ? (
        <p className="field-hint" role="status">
          {message}
        </p>
      ) : null}
    </div>
  );
}

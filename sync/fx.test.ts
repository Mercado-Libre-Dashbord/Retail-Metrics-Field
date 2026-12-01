import { describe, it, expect } from "vitest";
import { arDay, effectiveCost, parseBlueHistory, rateForDay, type FxContext } from "./fx";

const fx = (daily: [string, number][], overrides: [string, number][] = []): FxContext => ({
  daily: daily.map(([day, rate]) => ({ day, rate })),
  overrides: new Map(overrides),
});

describe("arDay", () => {
  it("usa el día de Argentina (UTC-3), no el de UTC", () => {
    // 01:00 UTC del 1/12 todavía es 30/11 en Argentina.
    expect(arDay("2026-12-01T01:00:00Z")).toBe("2026-11-30");
    expect(arDay("2026-12-01T12:00:00Z")).toBe("2026-12-01");
  });
});

describe("rateForDay", () => {
  const daily = fx([
    ["2026-11-26", 1500], // jueves
    ["2026-11-27", 1520], // viernes
    ["2026-11-30", 1540], // lunes
  ]);

  it("toma el cierre del día", () => {
    expect(rateForDay(daily, "2026-11-26")).toBe(1500);
    expect(rateForDay(daily, "2026-11-30")).toBe(1540);
  });

  it("sábado y domingo usan el cierre del viernes", () => {
    expect(rateForDay(daily, "2026-11-28")).toBe(1520);
    expect(rateForDay(daily, "2026-11-29")).toBe(1520);
  });

  it("un día posterior al último cierre usa el último que hay", () => {
    expect(rateForDay(daily, "2026-12-02")).toBe(1540);
  });

  it("antes del primer cierre no inventa un valor", () => {
    expect(rateForDay(daily, "2026-11-01")).toBeNull();
    expect(rateForDay(fx([]), "2026-11-01")).toBeNull();
  });

  it("el dólar fijo del mes pisa al diario, solo en ese mes", () => {
    const withFixed = fx(
      [
        ["2026-10-30", 1400],
        ["2026-11-27", 1520],
      ],
      [["2026-11", 1450]]
    );
    expect(rateForDay(withFixed, "2026-11-27")).toBe(1450);
    expect(rateForDay(withFixed, "2026-11-02")).toBe(1450);
    expect(rateForDay(withFixed, "2026-10-31")).toBe(1400);
  });
});

describe("effectiveCost", () => {
  const rates = fx([["2026-11-27", 1500]]);

  it("costo en dólares × dólar del día de la venta", () => {
    expect(effectiveCost({ cost: 10000, costUsd: 10 }, rates, "2026-11-27T15:00:00Z")).toBe(15000);
  });

  it("sin cotización disponible, queda el costo en pesos guardado", () => {
    expect(effectiveCost({ cost: 10000, costUsd: 10 }, fx([]), "2026-11-27T15:00:00Z")).toBe(10000);
    // venta anterior al primer cierre guardado
    expect(effectiveCost({ cost: 10000, costUsd: 10 }, rates, "2026-01-05T15:00:00Z")).toBe(10000);
  });

  it("un costo cargado en pesos no se toca", () => {
    expect(effectiveCost({ cost: 8000, costUsd: null }, rates, "2026-11-27T15:00:00Z")).toBe(8000);
    expect(effectiveCost({ cost: 8000 }, rates, "2026-11-27T15:00:00Z")).toBe(8000);
  });

  it("sin costo cargado devuelve null", () => {
    expect(effectiveCost(null, rates, "2026-11-27T15:00:00Z")).toBeNull();
  });

  it("redondea a centavos", () => {
    expect(effectiveCost({ cost: 0, costUsd: 3.3333 }, fx([["2026-11-27", 1234.567]]), "2026-11-27T15:00:00Z")).toBe(4115.18);
  });
});

describe("parseBlueHistory", () => {
  it("se queda con la punta venta, desde la fecha pedida, y descarta filas rotas", () => {
    const data = [
      { casa: "blue", compra: 1, venta: 1000, fecha: "2025-01-10" },
      { casa: "blue", compra: 1480, venta: 1500, fecha: "2026-11-26" },
      { casa: "blue", compra: 1, venta: 0, fecha: "2026-11-27" },
      { casa: "blue", fecha: "2026-11-28" },
      { casa: "blue", venta: 1520, fecha: "mañana" },
    ];
    expect(parseBlueHistory(data, "2026-01-01")).toEqual([{ day: "2026-11-26", rate: 1500 }]);
    expect(parseBlueHistory({ error: true }, "2026-01-01")).toEqual([]);
  });
});

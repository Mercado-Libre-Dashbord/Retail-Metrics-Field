-- 030 · Dólar por día para los costos cargados en USD. Correr tal cual en el
-- SQL Editor de Supabase. Idempotente.
--
-- Hasta ahora un costo en dólares se convertía a pesos UNA vez, al cargarlo, y
-- quedaba fijo. Ahora se guarda también el valor en dólares (cost_usd) y cada
-- venta lo multiplica por el dólar blue (punta venta) de su día. Los fines de
-- semana y feriados usan el último cierre anterior.
--
--   product_costs.cost_usd : costo por unidad en USD (NULL si se cargó en pesos).
--   fx_rates               : cierre diario del blue. Dato público, igual para todos.
--   fx_overrides           : dólar fijo para un mes de una cuenta (por ejemplo,
--                            un promedio para cerrar el mes). Pisa al diario.

ALTER TABLE product_costs ADD COLUMN IF NOT EXISTS cost_usd DOUBLE PRECISION;

-- Los costos ya cargados en dólares: el valor en USD se recupera del costo en
-- pesos y del tipo de cambio que se guardó junto a él.
UPDATE product_costs
   SET cost_usd = ROUND((cost / exchange_rate)::numeric, 4)
 WHERE cost_usd IS NULL AND cost_currency = 'USD' AND exchange_rate IS NOT NULL AND exchange_rate > 0;

CREATE TABLE IF NOT EXISTS fx_rates (
  day DATE PRIMARY KEY,
  rate DOUBLE PRECISION NOT NULL,
  source TEXT NOT NULL DEFAULT 'blue_venta',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE fx_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE fx_rates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fx_rates_shared ON fx_rates;
CREATE POLICY fx_rates_shared ON fx_rates TO app_user USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON fx_rates TO app_user;

CREATE TABLE IF NOT EXISTS fx_overrides (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  month DATE NOT NULL,
  rate DOUBLE PRECISION NOT NULL CHECK (rate > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, month)
);

ALTER TABLE fx_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE fx_overrides FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fx_overrides_isolation ON fx_overrides;
CREATE POLICY fx_overrides_isolation ON fx_overrides
  USING (account_id = app_current_account_id())
  WITH CHECK (account_id = app_current_account_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON fx_overrides TO app_user;

DO $$
DECLARE r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON fx_rates FROM %I', r);
      EXECUTE format('REVOKE ALL ON fx_overrides FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- Verificación: 3 filas.
SELECT table_name || '.' || column_name AS col FROM information_schema.columns
 WHERE (table_name = 'product_costs' AND column_name = 'cost_usd')
    OR (table_name = 'fx_rates' AND column_name = 'day')
    OR (table_name = 'fx_overrides' AND column_name = 'month');

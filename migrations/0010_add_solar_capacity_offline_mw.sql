-- Migration number: 0010 	 2026-12-14T10:00:00.000Z

-- Registry capacity in farm-sized steps that grid load shows has stopped
-- generating (src/capacity/offlineSteps.ts). It's still in installed_mw, but
-- not in distributed_mw, since nothing counts it anywhere. SQLite can't change
-- a generated column, so the table is rebuilt, keeping its rows.
CREATE TABLE solar_capacity_new (
    nsp TEXT NOT NULL,
    gxp TEXT NOT NULL,
    month_end TEXT NOT NULL,
    icp_count INTEGER NOT NULL,
    installed_mw REAL NOT NULL,
    dispatched_mw REAL NOT NULL,
    offline_mw REAL NOT NULL DEFAULT 0,
    distributed_mw REAL GENERATED ALWAYS AS (round(installed_mw - dispatched_mw - offline_mw, 3)) VIRTUAL,
    step_mw REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (nsp, month_end)
);
INSERT INTO solar_capacity_new (nsp, gxp, month_end, icp_count, installed_mw, dispatched_mw, step_mw)
    SELECT nsp, gxp, month_end, icp_count, installed_mw, dispatched_mw, step_mw FROM solar_capacity;
DROP TABLE solar_capacity;
ALTER TABLE solar_capacity_new RENAME TO solar_capacity;
CREATE INDEX IF NOT EXISTS solar_capacity_gxp_month_end ON solar_capacity (gxp, month_end);

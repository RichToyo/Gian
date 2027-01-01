-- Missing overrides preserve the routing defaults for existing agents.
CREATE TABLE IF NOT EXISTS agent_routing_profiles (
 agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
 plan_label TEXT NOT NULL DEFAULT '',
 pool_weight REAL NOT NULL DEFAULT 1.0 CHECK(pool_weight > 0 AND pool_weight <= 100),
 pacing_mode TEXT NOT NULL DEFAULT 'auto' CHECK(pacing_mode IN ('auto','rolling_and_weekly','weekly_only','monthly_and_short')),
 specialties TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(specialties) AND json_type(specialties) = 'array'),
 allowed_difficulties TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(allowed_difficulties) AND json_type(allowed_difficulties) = 'array'),
 max_effort TEXT NOT NULL DEFAULT '' CHECK(max_effort IN ('','low','medium','high','xhigh')),
 pa_delegation_enabled INTEGER NOT NULL DEFAULT 1 CHECK(pa_delegation_enabled IN (0,1)),
 exclusion_reason TEXT NOT NULL DEFAULT '',
 low_water_ratio REAL NOT NULL DEFAULT 0.15 CHECK(low_water_ratio >= 0 AND low_water_ratio <= 1),
 updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

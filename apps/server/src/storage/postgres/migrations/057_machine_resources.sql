-- The CPU and memory limits a machine's owner saved for its agents, { "cpus"?: number,
-- "memoryMib"?: number }, none while both are the defaults; and what its connector last reported of
-- its host and the limits it applies, { "host": {...}, "applied"?: {...} }, none from a connector
-- from before machine resources.
ALTER TABLE machines
	ADD COLUMN resource_limits jsonb CHECK (
		resource_limits IS NULL
		OR jsonb_typeof(resource_limits) = 'object'
		AND (resource_limits -> 'cpus' IS NULL OR jsonb_typeof(resource_limits -> 'cpus') = 'number')
		AND (
			resource_limits -> 'memoryMib' IS NULL
			OR jsonb_typeof(resource_limits -> 'memoryMib') = 'number'
		)
	),
	ADD COLUMN resource_report jsonb CHECK (
		resource_report IS NULL
		OR jsonb_typeof(resource_report) = 'object'
		AND jsonb_typeof(resource_report -> 'host') = 'object'
		AND (resource_report -> 'applied' IS NULL OR jsonb_typeof(resource_report -> 'applied') = 'object')
	);

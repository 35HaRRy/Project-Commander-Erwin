-- NULL keeps legacy accounts on their existing reservation behavior until reviewed.
ALTER TABLE budget_accounts ADD COLUMN IF NOT EXISTS task_default_micros bigint
    CHECK (task_default_micros IS NULL OR (scope = 'project' AND task_default_micros > 0));

GRANT UPDATE (task_default_micros) ON budget_accounts TO control_writer;

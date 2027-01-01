BEGIN;
INSERT INTO auth_users(user_id,email,display_name,global_role) VALUES ('fixture-reviewer-grant','fixture-reviewer-grant@example.test','Synthetic reviewer grant','owner');
UPDATE subscription_accounts SET connection_state = 'unavailable' WHERE provider = 'codex' AND connection_state = 'available';
UPDATE agent_assignment_versions SET status = 'superseded', superseded_at = clock_timestamp() WHERE scope_type = 'global' AND status = 'active';
INSERT INTO project_lifecycle (project_key, repository, lifecycle_status, intake_enabled, settings, workspace_root, credential_namespace)
VALUES ('REVIEWBILLINGTEST','example/reviewbillingtest','ready',true,'{"confidential":true,"permittedProviders":["anthropic","openai"],"operations":{}}','/w/reviewbillingtest','ns-reviewbillingtest');
INSERT INTO provider_routing_health (provider,state) VALUES ('openai','healthy') ON CONFLICT(provider) DO UPDATE SET state='healthy';
INSERT INTO project_review_consents (project_key,kind,awaited_providers,granted_by)
VALUES ('REVIEWBILLINGTEST','standing',ARRAY['openai'],'fixture');
-- Valid provider/account without executable review model must not expire consent.
INSERT INTO subscription_accounts(account_id,provider,account_alias,connection_state,validation_status,billing,connection_config,capabilities,validation_sample,unavailable_reasons,validation_id,owner_user_id,project_access_mode)
VALUES ('16500000-0000-4000-8000-000000000001','codex','!165-paid-test','available','available','{"choice":"paid-api","paidApiOptIn":true}','{"configHome":"/tmp/reviewbillingtest"}',
'{"authentication":{"status":"verified"},"acp":{"protocolVersion":1,"modelSelection":"verified","availableModels":[{"value":"unsupported"}]}}',
'{"sessionCreated":true,"modelSelectionVerified":true}','[]','16500000-0000-4000-8000-000000000002','fixture-reviewer-grant','all-my-projects');
DO $$ BEGIN
 IF (SELECT status FROM project_review_consents WHERE project_key='REVIEWBILLINGTEST') <> 'active' THEN RAISE EXCEPTION 'ineligible model expired consent'; END IF;
END $$;
-- A paid alternative that was not auto-selected must not expire consent.
UPDATE subscription_accounts SET billing='{"choice":"paid-api","paidApiOptIn":false}',
capabilities=jsonb_set(capabilities,'{acp,availableModels}','[{"value":"gpt-5.1-codex"}]'::jsonb)
WHERE account_id='16500000-0000-4000-8000-000000000001';
INSERT INTO subscription_accounts(account_id,provider,account_alias,connection_state,validation_status,billing,connection_config,capabilities,validation_sample,unavailable_reasons,validation_id,owner_user_id,project_access_mode)
SELECT '16500000-0000-4000-8000-000000000003',provider,'zz165-other','available','available','{"choice":"paid-api","paidApiOptIn":true}',
'{"configHome":"/tmp/reviewbillingtest-other"}',capabilities,validation_sample,'[]','16500000-0000-4000-8000-000000000004','fixture-reviewer-grant','all-my-projects'
FROM subscription_accounts WHERE account_id='16500000-0000-4000-8000-000000000001';
DO $$ BEGIN
 IF (SELECT status FROM project_review_consents WHERE project_key='REVIEWBILLINGTEST') <> 'active' THEN RAISE EXCEPTION 'unselected paid account expired consent'; END IF;
END $$;
-- A verified executable default paid account already opted into billing is eligible.
UPDATE subscription_accounts SET billing='{"choice":"paid-api","paidApiOptIn":true}'
WHERE account_id='16500000-0000-4000-8000-000000000001';
DO $$ BEGIN
 IF (SELECT status FROM project_review_consents WHERE project_key='REVIEWBILLINGTEST') <> 'expired' THEN RAISE EXCEPTION 'effective default paid account did not expire consent'; END IF;
END $$;
SET LOCAL ROLE event_writer;
DO $$ DECLARE rev uuid; BEGIN
 SELECT connection_revision INTO rev FROM subscription_accounts WHERE account_id='16500000-0000-4000-8000-000000000001';
 IF mark_reviewer_account_interrupted('16500000-0000-4000-8000-000000000001',gen_random_uuid(),'16500000-0000-4000-8000-000000000002') THEN RAISE EXCEPTION 'stale revision was accepted'; END IF;
 IF NOT mark_reviewer_account_interrupted('16500000-0000-4000-8000-000000000001',rev,'16500000-0000-4000-8000-000000000002') THEN RAISE EXCEPTION 'current account interruption failed'; END IF;
 IF (SELECT connection_state FROM subscription_accounts WHERE account_id='16500000-0000-4000-8000-000000000001') <> 'unavailable' THEN RAISE EXCEPTION 'interruption state not persisted'; END IF;
 IF (SELECT connection_state FROM subscription_accounts WHERE account_id='16500000-0000-4000-8000-000000000003') <> 'available' THEN RAISE EXCEPTION 'other account interrupted'; END IF;
 IF (SELECT state FROM provider_routing_health WHERE provider='openai') <> 'healthy' THEN RAISE EXCEPTION 'provider global health mutated'; END IF;
END $$;
RESET ROLE;
UPDATE subscription_accounts SET connection_state='unavailable' WHERE account_id='16500000-0000-4000-8000-000000000003';
-- Existing verified operator account validation restores the account and expires outage consent.
INSERT INTO project_review_consents (project_key,kind,awaited_providers,granted_by)
VALUES ('REVIEWBILLINGTEST','outage',ARRAY['openai'],'fixture');
UPDATE subscription_accounts SET connection_state='available', validation_id=gen_random_uuid(), unavailable_reasons='[]'
WHERE account_id='16500000-0000-4000-8000-000000000001';
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM project_review_consents WHERE project_key='REVIEWBILLINGTEST' AND status='active') THEN RAISE EXCEPTION 'manual recovery did not expire outage consent'; END IF;
END $$;
ROLLBACK;
SELECT 'REVIEW_ACCOUNT_SCOPE_OK';

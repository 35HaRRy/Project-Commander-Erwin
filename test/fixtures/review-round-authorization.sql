BEGIN;
INSERT INTO project_review_consents(consent_id,project_key,kind,awaited_providers,granted_by,status,ended_at,end_reason)
VALUES ('16590000-0000-4000-8000-000000000001','REVIEWROUNDTEST','standing',ARRAY['openai'],'fixture','expired',clock_timestamp(),'second-provider-available');
INSERT INTO project_review_consents(consent_id,project_key,kind,awaited_providers,granted_by)
VALUES ('16590000-0000-4000-8000-000000000002','REVIEWROUNDTEST','standing',ARRAY['openai'],'fixture'),
       ('16590000-0000-4000-8000-000000000003','REVIEWOTHERPROJECT','standing',ARRAY['openai'],'fixture');
SET LOCAL ROLE event_writer;
INSERT INTO independent_review_runs (
 jira_key,run,workflow_id,execution_id,mode,status,current_round,implementation_provider,implementation_tier,
 reviewer_provider,reviewer_tier,reviewer_model,reviewer_separation,review_consent_id,pull_request,rounds)
VALUES ('REVIEWROUNDTEST-1',1,'fixture',gen_random_uuid(),'native','in-progress',1,'claude-code','mid',
 'claude-code','mid','Opus','different-model','16590000-0000-4000-8000-000000000001','{}',
 '[{"round":1,"review":{"provider":"claude-code","sessionId":"A"},"reviewerModel":"Opus","reviewAuthorization":{"separation":"different-model","consentId":"16590000-0000-4000-8000-000000000001"}}]');
UPDATE independent_review_runs SET reviewer_provider='codex',reviewer_model='gpt-5.1-codex',reviewer_separation='different-provider',review_consent_id=NULL,
 rounds=rounds || '[{"round":2,"review":{"provider":"codex","sessionId":"independent"},"reviewerModel":"gpt-5.1-codex","reviewAuthorization":{"separation":"different-provider","consentId":null}}]'
WHERE jira_key='REVIEWROUNDTEST-1';
UPDATE independent_review_runs SET reviewer_provider='claude-code',reviewer_model='Sonnet',reviewer_separation='isolated-session',review_consent_id='16590000-0000-4000-8000-000000000002',
 rounds=rounds || '[{"round":3,"review":{"provider":"claude-code","sessionId":"B"},"reviewerModel":"Sonnet","reviewAuthorization":{"separation":"isolated-session","consentId":"16590000-0000-4000-8000-000000000002"}}]'
WHERE jira_key='REVIEWROUNDTEST-1';
DO $$ BEGIN
 IF (SELECT rounds #>> '{0,reviewAuthorization,consentId}' FROM independent_review_runs WHERE jira_key='REVIEWROUNDTEST-1') <> '16590000-0000-4000-8000-000000000001' THEN
   RAISE EXCEPTION 'original consent A lost';
 END IF;
 BEGIN
   UPDATE independent_review_runs SET rounds=jsonb_set(rounds,'{0,reviewAuthorization,consentId}','"16590000-0000-4000-8000-000000000002"')
    WHERE jira_key='REVIEWROUNDTEST-1';
   RAISE EXCEPTION 'rewrite of historical consent succeeded';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
   UPDATE independent_review_runs SET rounds=jsonb_set(rounds,'{2,reviewAuthorization,consentId}','"16590000-0000-4000-8000-000000000003"')
    WHERE jira_key='REVIEWROUNDTEST-1';
   RAISE EXCEPTION 'cross-Project consent was accepted';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
   UPDATE independent_review_runs SET rounds=rounds || '[{"round":4,"review":{"provider":"claude-code","sessionId":"no-provenance"}}]'
    WHERE jira_key='REVIEWROUNDTEST-1';
   RAISE EXCEPTION 'missing same-provider provenance accepted';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
END $$;
RESET ROLE;
ROLLBACK;
SELECT 'REVIEW_ROUND_AUTHORIZATION_OK';

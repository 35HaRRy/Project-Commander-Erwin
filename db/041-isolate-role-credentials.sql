ALTER ROLE event_writer PASSWORD NULL;
ALTER ROLE event_reader PASSWORD NULL;
ALTER ROLE control_writer PASSWORD NULL;

REVOKE CREATE ON SCHEMA public FROM event_writer, event_reader, control_writer, maintenance_writer, maintenance_reader;

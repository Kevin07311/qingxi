ALTER TABLE feedback ADD COLUMN context jsonb NOT NULL DEFAULT '{}';
CREATE TABLE demo_progress (
 session_id uuid NOT NULL REFERENCES demo_sessions(id), generation integer NOT NULL,
 step text NOT NULL CHECK(step IN ('A','B','C','D','ledger','quotation')),
 state text NOT NULL CHECK(state IN ('not_started','in_progress','completed')),
 version integer NOT NULL CHECK(version>0), updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(session_id,generation,step)
);
CREATE TABLE organizer_requests (
 session_id uuid NOT NULL REFERENCES demo_sessions(id), generation integer NOT NULL, request_id uuid NOT NULL,
 action text NOT NULL, payload_hash text NOT NULL, response jsonb NOT NULL,
 PRIMARY KEY(session_id,generation,request_id)
);

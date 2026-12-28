CREATE TABLE posting_photos (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL,
 generation integer NOT NULL,
 report_id uuid NOT NULL,
 supplement_id uuid REFERENCES posting_supplements(id),
 request_id uuid NOT NULL,
 storage_key text NOT NULL,
 sha256 text NOT NULL,
 original_sha256 text NOT NULL,
 recorder text NOT NULL,
 source text NOT NULL CHECK(source='native_capture'),
 received_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(session_id,generation,report_id) REFERENCES report_versions(session_id,generation,id),
 UNIQUE(session_id,generation,request_id)
);
CREATE INDEX posting_photos_report ON posting_photos(session_id,generation,report_id);
CREATE INDEX posting_supplements_report ON posting_supplements(session_id,generation,report_id,sequence);

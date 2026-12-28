CREATE TABLE trace_sites (
 id uuid PRIMARY KEY,
 name text NOT NULL,
 address text NOT NULL,
 business_type text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE sites ADD COLUMN company_id uuid;
ALTER TABLE sites ADD COLUMN trace_site_id uuid;

INSERT INTO trace_sites(id,name,address,business_type)
SELECT id,name,address,business_type FROM sites
ON CONFLICT(id) DO NOTHING;

UPDATE sites SET trace_site_id=id WHERE trace_site_id IS NULL;
UPDATE sites s SET company_id=(
 SELECT c.id FROM companies c
 WHERE c.session_id=s.session_id AND c.generation=s.generation
 ORDER BY c.name,c.id LIMIT 1
) WHERE s.company_id IS NULL;

ALTER TABLE sites ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE sites ALTER COLUMN trace_site_id SET NOT NULL;
ALTER TABLE sites ADD CONSTRAINT sites_company_scope
 FOREIGN KEY(session_id,generation,company_id) REFERENCES companies(session_id,generation,id);
ALTER TABLE sites ADD CONSTRAINT sites_trace_site
 FOREIGN KEY(trace_site_id) REFERENCES trace_sites(id);
CREATE INDEX sites_company ON sites(session_id,generation,company_id,id);
CREATE INDEX sites_trace_site ON sites(trace_site_id,session_id,generation);

ALTER TABLE auth_sessions ADD COLUMN company_id uuid;
ALTER TABLE auth_sessions ADD CONSTRAINT auth_company_scope
 FOREIGN KEY(session_id,generation,company_id) REFERENCES companies(session_id,generation,id);
DELETE FROM auth_sessions WHERE role='participant' AND company_id IS NULL;
CREATE INDEX auth_company ON auth_sessions(session_id,generation,company_id);

CREATE TABLE site_trace_codes (
 id uuid PRIMARY KEY,
 trace_site_id uuid NOT NULL REFERENCES trace_sites(id),
 token_hash text NOT NULL UNIQUE,
 token_ciphertext text NOT NULL,
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked')),
 issued_at timestamptz NOT NULL DEFAULT now(),
 revoked_at timestamptz,
 reason text,
 replaces_id uuid REFERENCES site_trace_codes(id),
 CHECK((status='active' AND revoked_at IS NULL) OR (status='revoked' AND revoked_at IS NOT NULL))
);
CREATE UNIQUE INDEX site_trace_code_one_active ON site_trace_codes(trace_site_id) WHERE status='active';
CREATE INDEX site_trace_codes_site_history ON site_trace_codes(trace_site_id,issued_at DESC);

CREATE TABLE site_applications (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL,
 generation integer NOT NULL,
 company_id uuid NOT NULL,
 request_id uuid NOT NULL,
 request_hash text NOT NULL,
 store_name text NOT NULL,
 address text NOT NULL,
 contact_name text NOT NULL,
 contact_phone text NOT NULL,
 business_type text NOT NULL,
 facilities jsonb NOT NULL DEFAULT '{}',
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 review_note text NOT NULL DEFAULT '',
 review_request_id uuid,
 reviewed_at timestamptz,
 trace_site_id uuid REFERENCES trace_sites(id),
 trace_code_id uuid REFERENCES site_trace_codes(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(session_id,generation,company_id) REFERENCES companies(session_id,generation,id),
 UNIQUE(session_id,generation,company_id,request_id),
 UNIQUE(session_id,generation,company_id,review_request_id)
);
CREATE INDEX site_applications_company ON site_applications(session_id,generation,company_id,created_at DESC);

ALTER TABLE consultation_messages ADD COLUMN company_id uuid;
UPDATE consultation_messages m SET company_id=s.company_id
FROM sites s
WHERE s.session_id=m.session_id AND s.generation=m.generation AND s.id=m.site_id
  AND m.company_id IS NULL;
UPDATE consultation_messages m SET company_id=s.company_id
FROM work_orders w JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id
WHERE w.session_id=m.session_id AND w.generation=m.generation AND w.id=m.work_order_id
  AND m.company_id IS NULL;
ALTER TABLE consultation_messages ADD CONSTRAINT consultation_company_scope
 FOREIGN KEY(session_id,generation,company_id) REFERENCES companies(session_id,generation,id);
CREATE INDEX consultation_messages_company ON consultation_messages(session_id,generation,company_id,created_at DESC);

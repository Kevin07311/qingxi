CREATE TABLE demo_sessions (
 id uuid PRIMARY KEY, title text NOT NULL, status text NOT NULL CHECK(status IN ('active','resetting','ended')),
 generation integer NOT NULL CHECK(generation>0), business_date date NOT NULL, seed_version text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
 reset_nonce uuid, reset_started_at timestamptz, reset_error text
);
CREATE UNIQUE INDEX one_demo_session ON demo_sessions ((true));
CREATE TABLE auth_sessions (
 token_hash text PRIMARY KEY, session_id uuid NOT NULL REFERENCES demo_sessions(id),generation integer NOT NULL,
 role text NOT NULL CHECK(role IN ('participant','organizer')), expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_expiration ON auth_sessions(expires_at);
CREATE TABLE companies (
 id uuid PRIMARY KEY,session_id uuid NOT NULL REFERENCES demo_sessions(id),generation integer NOT NULL,
 name text NOT NULL,credit_code text NOT NULL,qualification text NOT NULL,UNIQUE(session_id,generation,id)
);
CREATE TABLE people (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,company_id uuid NOT NULL,
 name text NOT NULL,role text NOT NULL,certificate_type text NOT NULL,certificate_number text NOT NULL,valid_until date NOT NULL,
 FOREIGN KEY(session_id,generation,company_id) REFERENCES companies(session_id,generation,id),UNIQUE(session_id,generation,id)
);
CREATE TABLE clients (
 id uuid PRIMARY KEY,session_id uuid NOT NULL REFERENCES demo_sessions(id),generation integer NOT NULL,name text NOT NULL,contact_name text NOT NULL,UNIQUE(session_id,generation,id)
);
CREATE TABLE sites (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,client_id uuid NOT NULL,
 scenario text NOT NULL CHECK(scenario IN ('A','B','C','D')),code text NOT NULL UNIQUE,name text NOT NULL,address text NOT NULL,
 manager text NOT NULL,business_type text NOT NULL,duct_ownership text NOT NULL,cleaning_scope text NOT NULL,
 cycle_days integer NOT NULL CHECK(cycle_days BETWEEN 1 AND 90),last_pass_date date,qr_token_hash text NOT NULL UNIQUE,
 FOREIGN KEY(session_id,generation,client_id) REFERENCES clients(session_id,generation,id),UNIQUE(session_id,generation,id)
);
CREATE TABLE components (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,site_id uuid NOT NULL,
 code text NOT NULL CHECK(code IN ('hood','baffle','water_wheel','duct','fan','purifier','photolysis')),
 name text NOT NULL,applicability text NOT NULL CHECK(applicability IN ('applicable','not_applicable')),
 reason text,confirmed_by text,template_version text NOT NULL,details jsonb NOT NULL DEFAULT '{}',
 CHECK(applicability='applicable' OR (length(reason)>0 AND length(confirmed_by)>0)),
 FOREIGN KEY(session_id,generation,site_id) REFERENCES sites(session_id,generation,id),UNIQUE(session_id,generation,id)
);
CREATE TABLE inspections (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,site_id uuid NOT NULL,
 code text NOT NULL UNIQUE,inspector text NOT NULL,business_date date NOT NULL,kind text NOT NULL,state text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),details jsonb NOT NULL DEFAULT '{}',
 FOREIGN KEY(session_id,generation,site_id) REFERENCES sites(session_id,generation,id),UNIQUE(session_id,generation,id)
);
CREATE TABLE work_orders (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,site_id uuid NOT NULL,
 code text NOT NULL UNIQUE,kind text NOT NULL CHECK(kind IN ('scheduled','thickness','reclean')),
 priority text NOT NULL CHECK(priority IN ('normal','high')),planned_date date NOT NULL,
 execution_state text NOT NULL CHECK(execution_state IN ('pending_assignment','assigned','preflight','in_progress','pending_acceptance','pending_restoration','pending_signature','issued','archived','voided')),
 acceptance_result text NOT NULL CHECK(acceptance_result IN ('pending','pass','fail','incomplete')),
 signature_state text NOT NULL CHECK(signature_state IN ('pending','contractor_signed','both_signed','client_refused')),
 responsible_person text NOT NULL,source_inspection_id uuid,parent_id uuid,reclean_deadline date,version integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(),details jsonb NOT NULL DEFAULT '{}',
 FOREIGN KEY(session_id,generation,site_id) REFERENCES sites(session_id,generation,id),
 FOREIGN KEY(session_id,generation,source_inspection_id) REFERENCES inspections(session_id,generation,id),
 FOREIGN KEY(session_id,generation,parent_id) REFERENCES work_orders(session_id,generation,id),UNIQUE(session_id,generation,id)
);
CREATE UNIQUE INDEX inspection_trigger_once ON work_orders(source_inspection_id) WHERE source_inspection_id IS NOT NULL;
CREATE INDEX work_order_site_state ON work_orders(session_id,generation,site_id,execution_state);
CREATE TABLE media_evidence (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,work_order_id uuid NOT NULL,component_id uuid NOT NULL,
 code text NOT NULL UNIQUE,position text NOT NULL,phase text NOT NULL CHECK(phase IN ('before','process','after','reinspection')),
 source text NOT NULL CHECK(source IN ('native_capture','controlled_import','external_reference','demo_fixture')),
 evidence_level text CHECK(evidence_level IN ('L1','L2','L3')),sha256 text NOT NULL,derived_sha256 text NOT NULL,
 storage_key text NOT NULL,derived_key text NOT NULL,mime text NOT NULL,size integer NOT NULL,width integer NOT NULL,height integer NOT NULL,
 captured_by text NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),business_date date NOT NULL,
 request_id uuid NOT NULL UNIQUE,details jsonb NOT NULL DEFAULT '{}',
 CHECK((source='demo_fixture' AND evidence_level IS NULL) OR (source<>'demo_fixture' AND evidence_level IS NOT NULL)),
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id),
 FOREIGN KEY(session_id,generation,component_id) REFERENCES components(session_id,generation,id),UNIQUE(session_id,generation,id)
);
CREATE TABLE thickness_measurements (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,inspection_id uuid,work_order_id uuid,component_id uuid NOT NULL,
 point_name text NOT NULL,thickness_mm numeric(8,2) NOT NULL CHECK(thickness_mm>=0),business_date date NOT NULL,
 recorded_by text NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),details jsonb NOT NULL DEFAULT '{}',
 CHECK(inspection_id IS NOT NULL OR work_order_id IS NOT NULL),
 FOREIGN KEY(session_id,generation,inspection_id) REFERENCES inspections(session_id,generation,id),
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id),
 FOREIGN KEY(session_id,generation,component_id) REFERENCES components(session_id,generation,id)
);
CREATE TABLE work_records (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,work_order_id uuid NOT NULL,component_id uuid NOT NULL,
 methods text[] NOT NULL,operator_name text NOT NULL,details jsonb NOT NULL,
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id),
 FOREIGN KEY(session_id,generation,component_id) REFERENCES components(session_id,generation,id)
);
CREATE TABLE safety_checklists (
 work_order_id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,details jsonb NOT NULL,
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id)
);
CREATE TABLE acceptance_checks (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,work_order_id uuid NOT NULL,component_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('visual','functional','quantitative')),state text NOT NULL CHECK(state IN ('pending','tested','not_tested','not_applicable')),
 result text NOT NULL CHECK(result IN ('pending','pass','fail','incomplete')),details jsonb NOT NULL,
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id),
 FOREIGN KEY(session_id,generation,component_id) REFERENCES components(session_id,generation,id)
);
CREATE TABLE hazards (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,work_order_id uuid NOT NULL,
 code text NOT NULL UNIQUE,description text NOT NULL,level text NOT NULL,state text NOT NULL CHECK(state IN ('open','rectified','handed_over')),responsible_party text NOT NULL,details jsonb NOT NULL,
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id)
);
CREATE TABLE restorations (
 work_order_id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,confirmed_by text NOT NULL,confirmed_at timestamptz NOT NULL DEFAULT now(),details jsonb NOT NULL,
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id)
);
CREATE TABLE signatures (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,work_order_id uuid NOT NULL,party text NOT NULL CHECK(party IN ('contractor','client')),
 name text NOT NULL,state text NOT NULL CHECK(state IN ('signed','refused')),signed_at timestamptz NOT NULL DEFAULT now(),snapshot_hash text NOT NULL,details jsonb NOT NULL,
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id)
);
CREATE TABLE report_versions (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,work_order_id uuid NOT NULL,
 code text NOT NULL UNIQUE,version integer NOT NULL,status text NOT NULL CHECK(status IN ('draft','generating','issued','superseded','voided')),
 snapshot jsonb NOT NULL,content_hash text NOT NULL,file_hash text,storage_key text,created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id),UNIQUE(work_order_id,version),UNIQUE(session_id,generation,id)
);
CREATE TABLE certificates (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,report_id uuid NOT NULL,code text NOT NULL UNIQUE,
 result text NOT NULL CHECK(result IN ('pass','fail','incomplete')),planned_location text NOT NULL,a4_key text,label_key text,
 FOREIGN KEY(session_id,generation,report_id) REFERENCES report_versions(session_id,generation,id),UNIQUE(session_id,generation,id)
);
CREATE TABLE posting_supplements (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,report_id uuid NOT NULL,certificate_id uuid NOT NULL,
 sequence integer NOT NULL,state text NOT NULL CHECK(state IN ('posted','unable_to_post')),location text NOT NULL,recorder text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),details jsonb NOT NULL,content_hash text NOT NULL,
 FOREIGN KEY(session_id,generation,report_id) REFERENCES report_versions(session_id,generation,id),
 FOREIGN KEY(session_id,generation,certificate_id) REFERENCES certificates(session_id,generation,id),UNIQUE(report_id,sequence)
);
CREATE TABLE verification_tokens (
 token_hash text PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,report_id uuid NOT NULL,
 expires_at timestamptz NOT NULL,revoked_at timestamptz,reason text,
 FOREIGN KEY(session_id,generation,report_id) REFERENCES report_versions(session_id,generation,id)
);
CREATE TABLE document_jobs (
 id uuid PRIMARY KEY,session_id uuid NOT NULL,generation integer NOT NULL,report_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN ('report','certificate_a4','certificate_label')),
 status text NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled')),attempts integer NOT NULL DEFAULT 0,
 locked_by uuid,lease_until timestamptz,next_attempt_at timestamptz NOT NULL DEFAULT now(),error_code text,verification_token_ciphertext text,
 created_at timestamptz NOT NULL DEFAULT now(),completed_at timestamptz,
 FOREIGN KEY(session_id,generation,report_id) REFERENCES report_versions(session_id,generation,id),UNIQUE(report_id,kind)
);
CREATE INDEX document_queue ON document_jobs(status,next_attempt_at);
CREATE TABLE feedback (
 id uuid PRIMARY KEY,session_id uuid NOT NULL REFERENCES demo_sessions(id),generation integer NOT NULL,item text NOT NULL,
 evaluation text NOT NULL CHECK(evaluation IN ('accepted','adjust','rejected')),notes text NOT NULL,created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE sites ADD COLUMN qr_token_ciphertext text;

CREATE TABLE site_verifications (
 work_order_id uuid PRIMARY KEY,
 session_id uuid NOT NULL,
 generation integer NOT NULL,
 site_id uuid NOT NULL,
 verified_at timestamptz NOT NULL DEFAULT now(),
 request_id uuid NOT NULL,
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id),
 FOREIGN KEY(session_id,generation,site_id) REFERENCES sites(session_id,generation,id),
 UNIQUE(session_id,generation,request_id)
);

CREATE TABLE work_order_events (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL,
 generation integer NOT NULL,
 work_order_id uuid NOT NULL,
 request_id uuid NOT NULL,
 action text NOT NULL,
 payload_hash text NOT NULL,
 response jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id),
 UNIQUE(session_id,generation,request_id)
);

CREATE UNIQUE INDEX work_record_once_per_component
 ON work_records(session_id,generation,work_order_id,component_id);
CREATE UNIQUE INDEX acceptance_check_once_per_kind
 ON acceptance_checks(session_id,generation,work_order_id,component_id,kind);
CREATE UNIQUE INDEX signature_once_per_party
 ON signatures(session_id,generation,work_order_id,party);

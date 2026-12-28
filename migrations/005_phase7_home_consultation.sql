CREATE TABLE consultation_messages (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES demo_sessions(id),
 generation integer NOT NULL,
 request_id uuid NOT NULL,
 request_hash text NOT NULL,
 code text NOT NULL,
 category text NOT NULL CHECK(category IN ('business','fault')),
 message text NOT NULL CHECK(length(message) BETWEEN 2 AND 2000),
 site_id uuid,
 work_order_id uuid,
 status text NOT NULL DEFAULT 'received' CHECK(status IN ('received','accepted','resolved')),
 organizer_note text NOT NULL DEFAULT '',
 version integer NOT NULL DEFAULT 1 CHECK(version > 0),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(session_id,generation,site_id) REFERENCES sites(session_id,generation,id),
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id),
 UNIQUE(session_id,generation,id),
 UNIQUE(session_id,generation,request_id),
 UNIQUE(code)
);
CREATE INDEX consultation_messages_inbox ON consultation_messages(session_id,generation,status,created_at DESC);

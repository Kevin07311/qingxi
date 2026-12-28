CREATE TABLE signature_uploads (
 storage_key text PRIMARY KEY,
 session_id uuid NOT NULL,
 generation integer NOT NULL,
 work_order_id uuid NOT NULL,
 account_id uuid,
 actor text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id)
);
CREATE INDEX signature_uploads_order ON signature_uploads(session_id,generation,work_order_id,account_id);

CREATE TABLE report_corrections (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL,
 generation integer NOT NULL,
 report_id uuid NOT NULL,
 sequence integer NOT NULL CHECK(sequence>0),
 reason text NOT NULL,
 content text NOT NULL,
 summary text NOT NULL,
 recorded_by text NOT NULL,
 actor text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 request_id uuid NOT NULL,
 content_hash text NOT NULL,
 FOREIGN KEY(session_id,generation,report_id) REFERENCES report_versions(session_id,generation,id),
 UNIQUE(report_id,sequence),
 UNIQUE(session_id,generation,request_id)
);
CREATE INDEX report_corrections_report ON report_corrections(session_id,generation,report_id,sequence);
CREATE FUNCTION prevent_report_correction_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'report corrections are append only'; END;
$$;
CREATE TRIGGER report_corrections_append_only BEFORE UPDATE OR DELETE ON report_corrections
 FOR EACH ROW EXECUTE FUNCTION prevent_report_correction_mutation();

CREATE FUNCTION prevent_report_snapshot_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF OLD.status IN ('issued','superseded','voided') OR OLD.file_hash IS NOT NULL THEN RAISE EXCEPTION 'issued report is immutable'; END IF;
  RETURN OLD;
 END IF;
 IF OLD.status IN ('issued','superseded','voided') OR NEW.status IN ('issued','superseded','voided') THEN
  IF OLD.snapshot IS DISTINCT FROM NEW.snapshot OR OLD.content_hash IS DISTINCT FROM NEW.content_hash THEN
   RAISE EXCEPTION 'issued report snapshot is immutable';
  END IF;
 END IF;
 IF (OLD.status IN ('issued','superseded','voided') OR OLD.file_hash IS NOT NULL) AND (OLD.file_hash IS DISTINCT FROM NEW.file_hash OR OLD.storage_key IS DISTINCT FROM NEW.storage_key) THEN
  RAISE EXCEPTION 'issued report file is immutable';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER report_snapshot_immutable BEFORE UPDATE OR DELETE ON report_versions
 FOR EACH ROW EXECUTE FUNCTION prevent_report_snapshot_mutation();

CREATE TABLE acceptance_history (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL,
 generation integer NOT NULL,
 work_order_id uuid NOT NULL,
 request_id uuid,
 event_type text NOT NULL CHECK(event_type IN ('baseline','assessment')),
 result text NOT NULL CHECK(result IN ('pending','pass','fail','incomplete')),
 checks jsonb NOT NULL,
 recorded_by text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id)
);
CREATE INDEX acceptance_history_order ON acceptance_history(session_id,generation,work_order_id,created_at,id);
CREATE FUNCTION prevent_history_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'history is append only'; END;
$$;
CREATE TRIGGER acceptance_history_append_only BEFORE UPDATE OR DELETE ON acceptance_history
 FOR EACH ROW EXECUTE FUNCTION prevent_history_mutation();
INSERT INTO acceptance_history(id,session_id,generation,work_order_id,event_type,result,checks,recorded_by,created_at)
SELECT gen_random_uuid(),w.session_id,w.generation,w.id,'baseline',w.acceptance_result,
       coalesce(jsonb_agg(jsonb_build_object('componentId',a.component_id,'kind',a.kind,'state',a.state,'result',a.result,'details',a.details) ORDER BY a.component_id,a.kind) FILTER (WHERE a.id IS NOT NULL),'[]'::jsonb),
       '',now()
FROM work_orders w LEFT JOIN acceptance_checks a ON a.session_id=w.session_id AND a.generation=w.generation AND a.work_order_id=w.id
GROUP BY w.session_id,w.generation,w.id,w.acceptance_result;

CREATE TABLE hazard_history (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL,
 generation integer NOT NULL,
 work_order_id uuid NOT NULL,
 hazard_id uuid NOT NULL,
 event_type text NOT NULL CHECK(event_type IN ('baseline','created','state_changed')),
 previous_state text,
 state text NOT NULL CHECK(state IN ('open','rectified','handed_over')),
 details jsonb NOT NULL,
 actor text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(session_id,generation,work_order_id) REFERENCES work_orders(session_id,generation,id),
 FOREIGN KEY(hazard_id) REFERENCES hazards(id)
);
CREATE INDEX hazard_history_order ON hazard_history(session_id,generation,work_order_id,created_at,id);
CREATE TRIGGER hazard_history_append_only BEFORE UPDATE OR DELETE ON hazard_history
 FOR EACH ROW EXECUTE FUNCTION prevent_history_mutation();
INSERT INTO hazard_history(id,session_id,generation,work_order_id,hazard_id,event_type,state,details,created_at)
SELECT gen_random_uuid(),session_id,generation,work_order_id,id,'baseline',state,details,now() FROM hazards;

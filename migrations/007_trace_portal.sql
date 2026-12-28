-- 第三阶段：门店扫码页与工单闭环。
-- E：由门店申请审核通过接入的门店（预约清洗），不受 A/B/C/D 演示场景约束。
ALTER TABLE sites DROP CONSTRAINT sites_scenario_check;
ALTER TABLE sites ADD CONSTRAINT sites_scenario_check CHECK(scenario IN ('A','B','C','D','E'));

-- 参与者登录后的操作身份：staff 施工人员（默认），store 门店负责人（绑定一个长期门店档案）。
ALTER TABLE auth_sessions ADD COLUMN actor text NOT NULL DEFAULT 'staff' CHECK(actor IN ('staff','store'));
ALTER TABLE auth_sessions ADD COLUMN store_trace_site_id uuid REFERENCES trace_sites(id);

-- 用长期门店码签到时，记录门店码编号和签到人。
ALTER TABLE site_verifications ADD COLUMN trace_code_id uuid REFERENCES site_trace_codes(id);
ALTER TABLE site_verifications ADD COLUMN checked_in_by text;

-- 门店预约。
CREATE TABLE store_requests (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL,
 generation integer NOT NULL,
 company_id uuid NOT NULL,
 trace_site_id uuid NOT NULL REFERENCES trace_sites(id),
 request_id uuid NOT NULL,
 request_hash text NOT NULL,
 contact_name text NOT NULL,
 contact_phone text NOT NULL,
 preferred_date date NOT NULL,
 note text NOT NULL DEFAULT '',
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected')),
 review_note text NOT NULL DEFAULT '',
 review_request_id uuid,
 work_order_id uuid,
 created_at timestamptz NOT NULL DEFAULT now(),
 reviewed_at timestamptz,
 FOREIGN KEY(session_id,generation,company_id) REFERENCES companies(session_id,generation,id),
 UNIQUE(session_id,generation,company_id,request_id),
 UNIQUE(session_id,generation,company_id,review_request_id),
 UNIQUE(session_id,generation,work_order_id)
);
CREATE INDEX store_requests_site ON store_requests(session_id,generation,trace_site_id,created_at DESC);

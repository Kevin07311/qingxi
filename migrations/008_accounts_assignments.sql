-- 第四阶段：跨代次账号、门店申请绑定与工单派工。
CREATE TABLE accounts (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES demo_sessions(id),
 username text NOT NULL UNIQUE,
 display_name text NOT NULL DEFAULT '',
 password_hash text NOT NULL,
 account_role text NOT NULL CHECK(account_role IN ('company_admin','staff','store')),
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','pending','disabled')),
 company_key text,
 trace_site_id uuid REFERENCES trace_sites(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(account_role<>'store' OR company_key IS NOT NULL),
 CHECK(account_role<>'company_admin' OR company_key IS NOT NULL)
);
CREATE INDEX accounts_session_company ON accounts(session_id,company_key,account_role,status);
ALTER TABLE auth_sessions ADD COLUMN account_id uuid REFERENCES accounts(id);
ALTER TABLE site_applications ADD COLUMN account_id uuid REFERENCES accounts(id);
ALTER TABLE site_applications ADD COLUMN review_hash text;
CREATE INDEX site_applications_account ON site_applications(account_id,created_at DESC);
CREATE TABLE order_assignments (
 account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 work_order_id uuid NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
 assigned_by uuid REFERENCES accounts(id),
 assigned_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(account_id,work_order_id),
 UNIQUE(work_order_id)
);
CREATE INDEX order_assignments_order ON order_assignments(work_order_id,account_id);
CREATE TABLE order_assignment_history (
 id uuid PRIMARY KEY,
 work_order_id uuid NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
 previous_account_id uuid REFERENCES accounts(id),
 account_id uuid NOT NULL REFERENCES accounts(id),
 assigned_by uuid REFERENCES accounts(id),
 assigned_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_assignment_history_order ON order_assignment_history(work_order_id,assigned_at DESC);

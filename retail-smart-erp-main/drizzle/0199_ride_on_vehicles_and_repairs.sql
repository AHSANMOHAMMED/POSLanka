-- Ride-On Vehicles, E-Bikes & Hobby Store (business type + serials, warranties, repairs, COD dispatches)
-- Also extends payment_method enum with BNPL/COD methods (koko, mintpay, cod) and sales.order_type.
-- Additive and idempotent.

ALTER TYPE "business_type" ADD VALUE IF NOT EXISTS 'RIDE_ON_VEHICLES_AND_REPAIRS';
ALTER TYPE "payment_method" ADD VALUE IF NOT EXISTS 'koko';
ALTER TYPE "payment_method" ADD VALUE IF NOT EXISTS 'mintpay';
ALTER TYPE "payment_method" ADD VALUE IF NOT EXISTS 'cod';

ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "specs" jsonb;
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "order_type" varchar(20) NOT NULL DEFAULT 'IN_STORE';

CREATE TABLE IF NOT EXISTS "product_serials" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "branch_id" uuid NOT NULL REFERENCES "warehouses"("id") ON DELETE CASCADE,
  "product_id" uuid NOT NULL REFERENCES "items"("id") ON DELETE CASCADE,
  "variant_id" uuid,
  "serial_number" varchar(255) NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'IN_STOCK',
  "sale_item_id" uuid REFERENCES "sale_items"("id") ON DELETE SET NULL,
  "warranty_expires_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "idx_product_serials_tenant" ON "product_serials" ("tenant_id");
CREATE INDEX IF NOT EXISTS "idx_product_serials_branch_product" ON "product_serials" ("tenant_id", "branch_id", "product_id");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_product_serials_tenant_serial" ON "product_serials" ("tenant_id", "serial_number");

CREATE TABLE IF NOT EXISTS "warranties" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "customer_id" uuid REFERENCES "customers"("id") ON DELETE SET NULL,
  "sale_id" uuid NOT NULL REFERENCES "sales"("id") ON DELETE CASCADE,
  "product_serial_id" uuid REFERENCES "product_serials"("id") ON DELETE SET NULL,
  "warranty_code" varchar(64) NOT NULL,
  "warranty_period_months" integer NOT NULL DEFAULT 12,
  "warranty_type" varchar(30) NOT NULL DEFAULT 'MOTOR_AND_BATTERY',
  "start_date" date NOT NULL,
  "end_date" date NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'ACTIVE',
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "idx_warranties_tenant" ON "warranties" ("tenant_id");
CREATE INDEX IF NOT EXISTS "idx_warranties_sale" ON "warranties" ("sale_id");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_warranties_tenant_code" ON "warranties" ("tenant_id", "warranty_code");

CREATE TABLE IF NOT EXISTS "repair_jobs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "branch_id" uuid NOT NULL REFERENCES "warehouses"("id") ON DELETE CASCADE,
  "job_number" varchar(50) NOT NULL,
  "customer_id" uuid REFERENCES "customers"("id") ON DELETE SET NULL,
  "product_id" uuid REFERENCES "items"("id") ON DELETE SET NULL,
  "serial_number" varchar(255),
  "vehicle_description" varchar(255) NOT NULL,
  "issue_reported" text NOT NULL,
  "technician_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "estimated_cost" numeric(12, 2) NOT NULL DEFAULT '0',
  "final_cost" numeric(12, 2),
  "status" varchar(30) NOT NULL DEFAULT 'RECEIVED',
  "notes" text,
  "sale_id" uuid REFERENCES "sales"("id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "completed_at" timestamptz
);
CREATE INDEX IF NOT EXISTS "idx_repair_jobs_tenant" ON "repair_jobs" ("tenant_id");
CREATE INDEX IF NOT EXISTS "idx_repair_jobs_status" ON "repair_jobs" ("tenant_id", "status");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_repair_jobs_tenant_job_number" ON "repair_jobs" ("tenant_id", "job_number");

CREATE TABLE IF NOT EXISTS "repair_job_parts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "repair_job_id" uuid NOT NULL REFERENCES "repair_jobs"("id") ON DELETE CASCADE,
  "spare_part_product_id" uuid NOT NULL REFERENCES "items"("id") ON DELETE RESTRICT,
  "quantity" numeric(12, 3) NOT NULL DEFAULT '1',
  "unit_price" numeric(12, 2) NOT NULL DEFAULT '0',
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "idx_repair_job_parts_tenant" ON "repair_job_parts" ("tenant_id");
CREATE INDEX IF NOT EXISTS "idx_repair_job_parts_job" ON "repair_job_parts" ("repair_job_id");

CREATE TABLE IF NOT EXISTS "order_dispatches" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "sale_id" uuid NOT NULL REFERENCES "sales"("id") ON DELETE CASCADE,
  "courier_name" varchar(120),
  "waybill_number" varchar(120),
  "cod_amount" numeric(12, 2) NOT NULL DEFAULT '0',
  "delivery_status" varchar(30) NOT NULL DEFAULT 'PENDING_DISPATCH',
  "cod_settled" boolean NOT NULL DEFAULT false,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "idx_order_dispatches_tenant" ON "order_dispatches" ("tenant_id");
CREATE INDEX IF NOT EXISTS "idx_order_dispatches_sale" ON "order_dispatches" ("sale_id");

-- Tenant isolation (RLS)
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['product_serials', 'warranties', 'repair_jobs', 'repair_job_parts', 'order_dispatches']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%s ON %I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I FOR ALL TO public USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
      tbl
    );
    EXECUTE format('DROP POLICY IF EXISTS platform_login_access ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY platform_login_access ON %I FOR ALL TO public USING (current_user <> ''app_user'' AND COALESCE(current_setting(''app.rls_strict'', true), '''') <> ''on'') WITH CHECK (current_user <> ''app_user'' AND COALESCE(current_setting(''app.rls_strict'', true), '''') <> ''on'')',
      tbl
    );
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO app_user', tbl);
    END IF;
  END LOOP;
END $$;

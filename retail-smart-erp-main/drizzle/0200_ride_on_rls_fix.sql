-- Fix RLS policies on Ride-On Vehicles & Repairs tables for already-migrated databases:
-- 1) Use NULLIF(current_setting('app.tenant_id', true), '')::uuid
-- 2) Add platform_login_access policy
-- 3) Grant CRUD to app_user role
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

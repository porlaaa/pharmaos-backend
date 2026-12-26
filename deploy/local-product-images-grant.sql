-- Existing local development database only. Owner must review and approve before applying.
-- Never use this script on a cloud/shared database or rerun local.sql on an existing DB.
BEGIN;
SET LOCAL lock_timeout = '4s';
SET LOCAL statement_timeout = '12s';
DO $$
BEGIN
  IF current_database() <> 'pharmaos_dev' THEN RAISE EXCEPTION 'development only'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r CROSS JOIN pg_class c
    WHERE r.rolname='pharma_api' AND NOT r.rolsuper AND NOT r.rolbypassrls
      AND c.oid='pharma.product_images'::regclass AND c.relrowsecurity
      AND NOT pg_has_role(r.oid,c.relowner,'MEMBER')
  ) THEN RAISE EXCEPTION 'unsafe role or RLS not enabled'; END IF;
END $$;
GRANT INSERT(org_id,product_id,uri) ON pharma.product_images TO pharma_api;
DO $$ BEGIN
  IF NOT (has_column_privilege('pharma_api','pharma.product_images','org_id','INSERT')
     AND has_column_privilege('pharma_api','pharma.product_images','product_id','INSERT')
     AND has_column_privilege('pharma_api','pharma.product_images','uri','INSERT'))
  THEN RAISE EXCEPTION 'grant validation failed'; END IF;
END $$;
COMMIT;

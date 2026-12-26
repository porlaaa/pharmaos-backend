-- Additional local structures only. Owner runs once in an isolated development database.
BEGIN;
DO $$ BEGIN IF current_database() <> 'pharmaos_dev' THEN RAISE EXCEPTION 'development only'; END IF; END $$;
SET LOCAL search_path=pharma,pg_catalog;
CREATE TABLE api_passwords(org_id uuid NOT NULL,user_id uuid PRIMARY KEY,hash text NOT NULL,FOREIGN KEY(org_id,user_id) REFERENCES users(org_id,id));
CREATE TABLE api_requests(org_id uuid NOT NULL,user_id uuid NOT NULL,branch_id uuid NOT NULL,key text NOT NULL,digest text NOT NULL,result jsonb,PRIMARY KEY(org_id,key),FOREIGN KEY(org_id,user_id) REFERENCES users(org_id,id),FOREIGN KEY(org_id,branch_id) REFERENCES branches(org_id,id));
CREATE TABLE api_dispatch(org_id uuid NOT NULL,transfer_id uuid PRIMARY KEY,approved_by uuid NOT NULL,FOREIGN KEY(org_id,transfer_id) REFERENCES stock_transfers(org_id,id),FOREIGN KEY(org_id,approved_by) REFERENCES employees(org_id,id));
CREATE TABLE api_qr(org_id uuid NOT NULL,sale_id uuid PRIMARY KEY,reference text NOT NULL,unique(org_id,reference),FOREIGN KEY(org_id,sale_id) REFERENCES sales(org_id,id));
CREATE TABLE api_cashiers(org_id uuid NOT NULL,sale_id uuid PRIMARY KEY,employee_id uuid NOT NULL,FOREIGN KEY(org_id,sale_id) REFERENCES sales(org_id,id),FOREIGN KEY(org_id,employee_id) REFERENCES employees(org_id,id));
DO $$ DECLARE t text; BEGIN
FOREACH t IN ARRAY ARRAY['api_passwords','api_requests','api_dispatch','api_qr','api_cashiers'] LOOP
EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
EXECUTE format('CREATE POLICY tenant ON %I USING (org_id=nullif(current_setting(''app.org'',true),'''')::uuid)',t);
END LOOP; END $$;
CREATE INDEX ON api_passwords(org_id,user_id);
CREATE INDEX ON api_requests(org_id,user_id);
CREATE INDEX ON api_requests(org_id,branch_id);
CREATE INDEX ON api_dispatch(org_id,transfer_id);
CREATE INDEX ON api_dispatch(org_id,approved_by);
CREATE INDEX ON api_qr(org_id,sale_id);
CREATE INDEX ON api_cashiers(org_id,sale_id);
CREATE INDEX ON api_cashiers(org_id,employee_id);
CREATE ROLE pharma_api NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
GRANT USAGE ON SCHEMA pharma TO pharma_api;
GRANT INSERT ON branches, system_settings TO pharma_api;
GRANT UPDATE(settings) ON system_settings TO pharma_api;
GRANT UPDATE(name,code) ON suppliers TO pharma_api;
GRANT SELECT ON ALL TABLES IN SCHEMA pharma TO pharma_api;
GRANT EXECUTE ON FUNCTION fefo(uuid,uuid,uuid) TO pharma_api;
GRANT UPDATE(id) ON purchase_requests,stock_requests,supplier_invoices TO pharma_api;
GRANT UPDATE(hash) ON api_passwords TO pharma_api;
GRANT INSERT ON supplier_credits,transfer_losses,operating_entries,stock_requests,stock_decisions,purchase_requests,purchase_decisions,transfer_receipts,transfer_cancellations,supplier_payments,supplier_invoices,deliveries,quarantine_items,quarantine_disposals,api_passwords,api_requests,api_dispatch,api_qr,api_cashiers,audit_logs,users,employees,user_sessions,employee_branch_assignments,user_roles,roles,permissions,role_permissions,products,product_categories,product_units,product_barcodes,price_lists,price_list_items,medicine_details,active_ingredients,product_active_ingredients,medicine_registration_details,medicine_regulatory_classes,dosage_forms,restricted_sale_rules,suppliers,supplier_products,warehouses,reorder_rules,inventory_batches,inventory_transactions,inventory_movements,stock_reservations,stock_adjustments,stock_adjustment_items,stock_counts,stock_count_items,stock_transfers,stock_transfer_items,stock_transfer_batch_allocations,product_recalls,product_recall_batches,purchase_orders,purchase_order_items,goods_receipts,goods_receipt_items,supplier_returns,supplier_return_items,customers,customer_groups,customer_credit_limits,wholesale_orders,wholesale_order_items,sales,sale_items,sale_item_batch_allocations,pharmacist_approvals,prescription_references,sales_returns,sales_return_items,payments,payment_allocations,refunds,receipts,cash_registers,cash_sessions,cash_movements,invoices,invoice_items,credit_notes TO pharma_api;
GRANT UPDATE ON api_requests,user_sessions,users,employees,products,inventory_batches,purchase_orders,sales,cash_sessions,customer_credit_limits TO pharma_api;
-- Row locks require UPDATE privilege. Grant a single column on locked relations.
GRANT UPDATE(id) ON stock_counts,sale_items,payments,sales_returns,customers,stock_transfers,stock_reservations,goods_receipt_items TO pharma_api;
ALTER FUNCTION project_balance() SECURITY DEFINER;
-- Only permit locking balances. Projection writes are made by the existing trigger.
GRANT UPDATE(id) ON inventory_balances TO pharma_api;
GRANT UPDATE(employee_id) ON api_cashiers TO pharma_api;
GRANT UPDATE(status) ON wholesale_orders TO pharma_api;
CREATE FUNCTION credit_used(customer uuid) RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pharma AS $$
 SELECT coalesce(sum(outstanding),0) FROM pharma.accounts_receivable WHERE org_id=current_setting('app.org')::uuid AND customer_id=customer
$$;
REVOKE ALL ON FUNCTION credit_used(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION credit_used(uuid) TO pharma_api;
INSERT INTO payment_methods(org_id,code) SELECT id,'CASH' FROM organizations;
GRANT INSERT(org_id,product_id,attribute,value), UPDATE(value) ON product_attributes TO pharma_api;
GRANT INSERT(org_id,product_id,uri) ON product_images TO pharma_api;
COMMIT;

# REST API v1

ใช้ base URL http://127.0.0.1:3000/api/v1 และ Swagger ที่ /docs เฉพาะ development ข้อมูลด้านล่างสร้างจาก route ที่ใช้งานจริง จำนวนเงินและจำนวนสินค้าเป็น decimal string วันที่ใช้ YYYY-MM-DD เวลาใช้ ISO UTC

ส่ง Authorization Bearer และ X-Branch-Id สำหรับธุรกิจ ทุกคำสั่งแก้ไขนอก auth ต้องมี Idempotency-Key ยาว 8–100 ตัวอักษร GET ใช้ query ส่วน POST, PATCH, DELETE ใช้ JSON รวมถึง DELETE products ที่ต้องส่ง id ใน body ข้อมูลที่แสดงเป็นชื่อ field บังคับ ดูตัวเลือกและ nested items ใน [OpenAPI](../openapi.json)

400 ข้อมูลผิดรูปแบบ · 401 ต้องเข้าสู่ระบบ · 403 สิทธิ์ไม่พอ · 404 ไม่พบรายการที่เข้าถึงได้ · 409 ขัดกับกฎหรือคีย์ซ้ำ · 429 เกินจำนวนคำขอ

| Method | Path | Scope | Required inputs |
|---|---|---|---|
| GET | health/live | public | |
| GET | health/ready | public | |
| POST | auth/login | public | org_id, subject, password |
| POST | auth/refresh | public | org_id, refresh_token |
| POST | auth/logout | self |  |
| GET | auth/me | self |  |
| GET | admin/users | admin |  |
| GET | admin/employees | admin |  |
| GET | admin/audit_logs | admin |  |
| GET | admin/employee_branch_assignments | admin |  |
| GET | admin/user_roles | admin |  |
| GET | admin/role_permissions | admin |  |
| GET | admin/roles | admin |  |
| POST | admin/roles | admin | code |
| GET | admin/permissions | admin |  |
| POST | admin/permissions | admin | code |
| POST | admin/grant | admin | role_id, permission_id |
| POST | admin/assign-role | admin | user_id, role_id |
| POST | admin/assign-branch | admin | employee_id, branch_id |
| POST | admin/users | admin | subject, password, role_id, staff_no, name, branch_id |
| POST | admin/disable | admin | user_id |
| POST | auth/password | read | current_password, password |
| POST | admin/reset-password | admin | id, password |
| GET | warehouses | inventory |  |
| POST | warehouses | inventory | code, central |
| GET | batches | inventory |  |
| POST | batches | inventory | product_id, lot, expires_on, cost |
| GET | reorder | inventory |  |
| POST | reorder | inventory | warehouse_id, product_id, minimum, target |
| GET | branches | read |  |
| GET | inventory/reservations | inventory |  |
| POST | inventory/release-expired | inventory |  |
| GET | inventory/balances | read | warehouse_id |
| GET | inventory/trace | inventory | batch_id |
| GET | inventory/fefo | inventory | warehouse_id, product_id |
| POST | inventory/reserve | inventory | warehouse_id, batch_id, quantity, expires_at |
| POST | inventory/release | inventory | id |
| POST | inventory/adjust | inventory | warehouse_id, batch_id, quantity, direction, reason |
| POST | inventory/count | inventory | warehouse_id, batch_id, counted |
| POST | inventory/recall | pharmacy | batch_id, reference, reason |
| POST | transfers | transfer | source_id, destination_id, batch_id, quantity |
| GET | transfers | transfer |  |
| GET | transfers/lines | transfer | id |
| POST | transfers/cancel | transfer | id, reason |
| POST | transfers/approve | approve | id |
| GET | transfers/losses | transfer |  |
| POST | transfers/loss | transfer | id, allocation_id, quantity, reason |
| POST | transfers/receive | transfer | id |
| GET | inventory/counts | inventory |  |
| POST | inventory/approve-count | inventory | id, reason |
| GET | inventory/quarantine | inventory |  |
| POST | inventory/dispose | inventory | id, reason |
| GET | cash/registers | pos |  |
| POST | cash/registers | pos | branch_id, code |
| POST | cash/open | pos | register_id, opening |
| GET | cash/history | pos |  |
| POST | cash/close | pos | id, counted |
| POST | payments | pos | sale_id, amount |
| POST | payments/customer | pos | customer_id, amount |
| POST | pos/returns | returns | sale_id |
| GET | products | read |  |
| GET | products/detail | read | id |
| GET | products/barcode | read | barcode |
| GET | products/scan | read | barcode |
| POST | products/recognize | catalog | photos |
| POST | products/scan-register | catalog | sku, name, category_id, base_unit, barcode |
| POST | products | catalog | sku, name, category_id, base_unit |
| POST | products/import | catalog | items |
| PATCH | products | catalog | id, name, category_id |
| DELETE | products | catalog | id |
| POST | products/validate-import | catalog | items |
| GET | categories | catalog |  |
| POST | categories | catalog | name |
| GET | units | catalog |  |
| POST | units | catalog | product_id, unit, factor |
| GET | barcodes | catalog |  |
| POST | barcodes | catalog | unit_id, barcode |
| GET | price-lists | catalog |  |
| POST | price-lists | catalog | code |
| GET | prices | catalog |  |
| POST | prices | catalog | list_id, unit_id, price, starts_at |
| GET | medicine/classes | pharmacy |  |
| POST | medicine/classes | pharmacy | code, controlled |
| GET | medicine/rules | pharmacy |  |
| POST | medicine/rules | pharmacy | class_id, approval, prescription |
| GET | medicine/forms | pharmacy |  |
| POST | medicine/forms | pharmacy | name |
| GET | medicine/ingredients | pharmacy |  |
| POST | medicine/ingredients | pharmacy | name |
| GET | medicine/composition | pharmacy |  |
| POST | medicine/composition | pharmacy | medicine_id, ingredient_id, strength, unit |
| GET | medicine/registrations | pharmacy |  |
| POST | medicine/registrations | pharmacy | medicine_id, number |
| POST | medicine | pharmacy | product_id, class_id, form_id |
| GET | medicine | read |  |
| GET | medicine/sales | pharmacy |  |
| POST | pos/validate | pos | warehouse_id, items |
| POST | pos/suspend | pos | warehouse_id, items |
| POST | pos/sales | pos | warehouse_id, items |
| POST | pos/checkout | pos | sale_id |
| GET | pos/sales | pos |  |
| GET | pos/receipt | pos | sale_id |
| POST | pos/qr | pos | sale_id, reference |
| POST | medicine/approve | pharmacy | item_id |
| GET | customers | customers |  |
| POST | customers | customers | name, code |
| GET | customer-groups | customers |  |
| POST | customer-groups | customers | name |
| GET | credit-limits | credit |  |
| POST | credit-limits | credit | customer_id, amount |
| POST | wholesale/orders | wholesale | warehouse_id, customer_id, items |
| GET | wholesale/orders | wholesale |  |
| GET | invoices | pos |  |
| GET | credit-notes | returns |  |
| GET | suppliers | purchase |  |
| POST | suppliers | purchase | code, name |
| GET | supplier-products | purchase |  |
| POST | supplier-products | purchase | supplier_id, unit_id, cost |
| GET | purchases | purchase |  |
| POST | purchases | purchase | warehouse_id, supplier_id, items |
| POST | purchases/approve | approve | id |
| POST | purchases/receive | purchase | line_id, quantity, lot, expires_on |
| POST | purchases/return | purchase | received_id, quantity |
| GET | reports/hourly | report | from, to |
| GET | reports/daily | report | from, to |
| GET | reports/monthly | report | from, to |
| GET | reports/branch | report | from, to |
| GET | reports/customers | report | from, to |
| GET | reports/wholesale | report | from, to |
| GET | reports/cashiers | report | from, to |
| GET | reports/product | report | from, to |
| GET | reports/profit | report | from, to |
| GET | reports/purchases | report | from, to |
| GET | reports/receivables | report |  |
| GET | reports/valuation | report |  |
| GET | reports/low-stock | inventory |  |
| GET | reports/expiry | inventory | through |
| GET | reports/settlements | report | from, to |
| GET | reports/khay9 | report | from, to |
| GET | reports/tax | report | from, to |
| GET | reports/operations | finance | from, to |
| GET | reports/margin | report | from, to |
| GET | reports/overview | report | from, to |
| GET | reports/recalls | pharmacy | from, to |
| GET | reports/khay10 | pharmacy | from, to |
| GET | reports/khay11 | pharmacy | from, to |
| GET | reports/khay13 | pharmacy | from, to |
| GET | reports/aging | report |  |
| GET | reports/slow | inventory |  |
| GET | workspace/units | read |  |
| GET | workspace | read |  |
| GET | pos/catalog | pos | warehouse_id |
| GET | pos/buyers | pos |  |
| GET | cash/sessions | pos |  |
| GET | purchases/lines | purchase | purchase_id |
| GET | purchases/receipts | purchase |  |
| PATCH | suppliers | purchase | id, name, code |
| GET | admin/branches | admin |  |
| POST | admin/branches | admin | code, name |
| GET | admin/settings | admin |  |
| POST | admin/settings | admin | days |
| GET | alerts | inventory |  |
| POST | pos/expire | pos |  |
| GET | pos/qr-status | pos | sale_id |
| GET | inventory/requests | inventory |  |
| POST | inventory/requests | inventory | warehouse_id, quantity, reason, product_id |
| POST | inventory/requests/reject | inventory | id, reason |
| GET | purchases/requests | purchase |  |
| POST | purchases/requests | purchase | warehouse_id, quantity, reason, unit_id |
| POST | purchases/requests/reject | purchase | id, reason |
| POST | inventory/request-transfer | inventory | id |
| POST | purchases/request-order | purchase | id, supplier_id, unit_price |
| GET | payables | finance |  |
| POST | payables | finance | purchase_id, number, total, due_on |
| GET | payables/credits | finance |  |
| GET | payables/payments | finance |  |
| POST | payables/payments | finance | invoice_id, amount, reference |
| GET | finance/entries | finance |  |
| POST | finance/entries | finance | kind, amount, category, reason |
| GET | wholesale/picking | wholesale |  |
| POST | wholesale/deliveries | wholesale | item_id, quantity, reference |
| GET | wholesale/deliveries | wholesale |  |

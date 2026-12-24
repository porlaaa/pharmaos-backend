# Backend ของ PharmaOS

หาก clone เฉพาะ API ให้รัน `npm.cmd ci --ignore-scripts` แล้ว `npm.cmd run build` จากราก repo นี้ เดโมและ integration tests ต้องมี database ในโฟลเดอร์ข้างกันตาม [คู่มือรวม](https://github.com/porlaaa/pharmaos/blob/main/docs/repositories.md)

NestJS ให้บริการ API ใต้ /api/v1 ใช้ PostgreSQL ร่วมกันในแอปเดียว ดู [สถาปัตยกรรม](https://github.com/porlaaa/pharmaos/blob/main/docs/backend-architecture.md) · [การเข้าสู่ระบบ](https://github.com/porlaaa/pharmaos/blob/main/docs/authentication.md) · [API Reference](docs/api-reference.md)

## เปิดเฉพาะ API ในเครื่อง

จากราก [pharmaos](https://github.com/porlaaa/pharmaos/blob/main/README.md) ที่ clone พร้อม submodulesบน Windows x64 ใช้ Node.js 22.18 ขึ้นไป สคริปต์สร้าง PostgreSQL ชั่วคราวในเครื่องพร้อมข้อมูลจำลอง กำหนดรหัสใหม่อย่างน้อย 12 ตัวอักษรและไม่เกิน 72 ไบต์ UTF-8

```powershell
Set-Location backend
npm.cmd ci --ignore-scripts
npm.cmd run build
$pw = Read-Host 'Local demo password' -AsSecureString
$env:DEMO_PASSWORD = [System.Net.NetworkCredential]::new('', $pw).Password
try { npm.cmd run demo } finally { Remove-Item Env:DEMO_PASSWORD }
```

เปิด [Swagger](http://127.0.0.1:3000/docs) ใช้ org_id ที่แสดงในเทอร์มินัล ชื่อ demo-1 และรหัสที่ตั้งไว้ หยุดด้วย Ctrl+C ห้ามใช้ local.sql, scripts/setup.cjs หรือ seed กับฐานข้อมูลร่วมและ RDS

## เส้นทางของคำขอ

- [app.ts](src/app.ts), [auth.ts](src/auth.ts) และ [core.ts](src/core.ts) จัดการเส้นทาง เซสชัน สิทธิ์ การตรวจข้อมูล และขอบเขตธุรกรรม
- [catalog.ts](src/catalog.ts), [stock.ts](src/stock.ts) และ [purchase.ts](src/purchase.ts) ดูแลสินค้า สต็อก และการจัดซื้อ
- [sales.ts](src/sales.ts), [payments.ts](src/payments.ts) และ [returns.ts](src/returns.ts) ดูแลงานขาย การรับเงินและการคืนสินค้า
- [workspace.ts](src/workspace.ts), [operations.ts](src/operations.ts), [reports.ts](src/reports.ts) และ [scheduler.ts](src/scheduler.ts) รองรับหน้าทำงาน งานปฏิบัติการ รายงานและงานตามเวลา

ส่ง Bearer token และ X-Branch-Id ตามขอบเขตสิทธิ์ ใช้ Idempotency-Key เดิมเมื่อส่งรายการเดิมซ้ำหลังเครือข่ายขัดข้อง รายการใหม่ใช้คีย์ใหม่ ส่งจำนวนเงินเป็นสตริงทศนิยม ให้เซิร์ฟเวอร์ตรวจราคา ผู้อนุมัติและสถานะการชำระเงิน

## ตรวจและปรับปรุง API

จาก backend รันตามลำดับ [วิธีทดสอบ](https://github.com/porlaaa/pharmaos/blob/main/docs/backend-testing.md) เมื่อแก้ route ให้ตรวจผลต่างของ [OpenAPI](openapi.json), [Postman](pharmaos.postman_collection.json) และ [ตาราง API](docs/api-reference.md) ก่อน commit เก็บค่าลับไว้นอก collection

```powershell
npm.cmd run lint
npm.cmd run typecheck
npm.cmd test
npm.cmd run spec
```

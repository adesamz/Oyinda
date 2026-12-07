-- Vendor (supplier) account the loan is disbursed to. Optional on the application; when present it is a 10-digit NUBAN.
ALTER TABLE facility_request ADD COLUMN supplier_account text CHECK (supplier_account IS NULL OR supplier_account ~ '^[0-9]{10}$');

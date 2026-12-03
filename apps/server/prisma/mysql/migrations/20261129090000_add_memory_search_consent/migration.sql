-- Account consent must remain server-readable when account settings are encrypted.
ALTER TABLE `Account` ADD COLUMN `memorySearchEnabled` BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE `Account` ADD COLUMN `memorySearchRevision` INTEGER NOT NULL DEFAULT 0;

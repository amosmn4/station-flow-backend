-- AlterTable
ALTER TABLE `Station` ADD COLUMN `shiftPlan` JSON NULL,
    ADD COLUMN `fixedAssets` INTEGER NOT NULL DEFAULT 0;

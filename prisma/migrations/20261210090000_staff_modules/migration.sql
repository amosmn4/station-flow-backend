-- AlterTable
ALTER TABLE `Employee` ADD COLUMN `module` VARCHAR(191) NOT NULL DEFAULT 'Fuel',
    ADD COLUMN `phone` VARCHAR(191) NULL;

-- CreateIndex
CREATE INDEX `Employee_stationId_module_idx` ON `Employee`(`stationId`, `module`);

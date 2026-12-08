-- AlterTable
ALTER TABLE `StationStock` ADD COLUMN `category` VARCHAR(191) NULL,
    ADD COLUMN `costPrice` INTEGER NULL,
    ADD COLUMN `grade` VARCHAR(191) NULL,
    ADD COLUMN `packSize` VARCHAR(191) NULL,
    ADD COLUMN `reorderLevel` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `sellingPrice` INTEGER NULL,
    ADD COLUMN `sku` VARCHAR(191) NULL,
    ADD COLUMN `supplierId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `StationTransaction` ADD COLUMN `workRecordId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `FleetInvoice` ADD COLUMN `workRecordId` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `StationWorkRecord` (
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(191) NOT NULL,
    `reference` VARCHAR(191) NOT NULL,
    `status` VARCHAR(191) NOT NULL,
    `details` JSON NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `StationWorkRecord_stationId_kind_status_idx`(`stationId`, `kind`, `status`),
    UNIQUE INDEX `StationWorkRecord_stationId_kind_reference_key`(`stationId`, `kind`, `reference`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `StationStock_stationId_sku_key` ON `StationStock`(`stationId`, `sku`);

-- AddForeignKey
ALTER TABLE `StationWorkRecord` ADD CONSTRAINT `StationWorkRecord_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

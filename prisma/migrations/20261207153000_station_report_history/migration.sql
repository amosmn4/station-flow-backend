-- AlterTable
ALTER TABLE `Station` ADD COLUMN `archivedAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `User` MODIFY `status` ENUM('Inactive', 'Active', 'Pending') NOT NULL DEFAULT 'Active';

-- AlterTable
ALTER TABLE `Employee` ADD COLUMN `archivedAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `StationPump` ADD COLUMN `archivedAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `StationFuelShift` ADD COLUMN `voidedAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `StationStock` ADD COLUMN `archivedAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `StationTransaction` ADD COLUMN `voidedAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `FleetClient` ADD COLUMN `archivedAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `FleetInvoice` ADD COLUMN `voidedAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `FleetPayment` ADD COLUMN `voidedAt` DATETIME(3) NULL;

-- CreateTable
CREATE TABLE `SavedStationReport` (
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `scope` VARCHAR(191) NOT NULL,
    `criteria` JSON NOT NULL,
    `snapshot` JSON NOT NULL,

    INDEX `SavedStationReport_stationId_scope_createdAt_idx`(`stationId`, `scope`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AlterTable
ALTER TABLE `FleetClient` ADD COLUMN `importBatchId` VARCHAR(191) NULL;
CREATE INDEX `FleetClient_importBatchId_idx` ON `FleetClient`(`importBatchId`);

-- AlterTable
ALTER TABLE `FleetInvoice` ADD COLUMN `importBatchId` VARCHAR(191) NULL;
CREATE INDEX `FleetInvoice_importBatchId_idx` ON `FleetInvoice`(`importBatchId`);

-- AlterTable
ALTER TABLE `FleetPayment` ADD COLUMN `importBatchId` VARCHAR(191) NULL;
CREATE INDEX `FleetPayment_importBatchId_idx` ON `FleetPayment`(`importBatchId`);

-- AlterTable
ALTER TABLE `FuelPurchase` ADD COLUMN `importBatchId` VARCHAR(191) NULL;
CREATE INDEX `FuelPurchase_importBatchId_idx` ON `FuelPurchase`(`importBatchId`);

-- CreateTable
CREATE TABLE `ImportBatch` (
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(20) NOT NULL,
    `fileName` VARCHAR(190) NOT NULL,
    `rows` INTEGER NOT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `undoneAt` DATETIME(3) NULL,

    INDEX `ImportBatch_stationId_createdAt_idx`(`stationId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ImportedSale` (
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `batchId` VARCHAR(191) NOT NULL,
    `day` VARCHAR(10) NOT NULL,
    `label` VARCHAR(40) NOT NULL,
    `fuelType` VARCHAR(20) NOT NULL,
    `litres` DECIMAL(14, 2) NOT NULL,
    `amount` INTEGER NOT NULL,
    `cash` INTEGER NOT NULL DEFAULT 0,
    `mpesa` INTEGER NOT NULL DEFAULT 0,
    `bank` INTEGER NOT NULL DEFAULT 0,
    `credit` INTEGER NOT NULL DEFAULT 0,
    `expenses` INTEGER NOT NULL DEFAULT 0,

    INDEX `ImportedSale_batchId_idx`(`batchId`),
    UNIQUE INDEX `ImportedSale_stationId_day_label_fuelType_key`(`stationId`, `day`, `label`, `fuelType`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ImportBatch` ADD CONSTRAINT `ImportBatch_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ImportedSale` ADD CONSTRAINT `ImportedSale_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ImportedSale` ADD CONSTRAINT `ImportedSale_batchId_fkey` FOREIGN KEY (`batchId`) REFERENCES `ImportBatch`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;


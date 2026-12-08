-- AlterTable
ALTER TABLE `StationFuelShift` ADD COLUMN `card` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `credit` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `discount` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `meterClosing` DECIMAL(14, 3) NULL,
    ADD COLUMN `meterOpening` DECIMAL(14, 3) NULL,
    ADD COLUMN `saleDay` VARCHAR(191) NULL,
    ADD COLUMN `submittedAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `StationFuelCloseout` ADD COLUMN `card` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `credit` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `discount` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `meterClosing` DECIMAL(14, 3) NULL,
    ADD COLUMN `meterOpening` DECIMAL(14, 3) NULL,
    ADD COLUMN `saleDay` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `StationTransaction` ADD COLUMN `discount` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `employeeId` VARCHAR(191) NULL,
    ADD COLUMN `staffName` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `FleetClient` (
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `email` VARCHAR(191) NULL,
    `phone` VARCHAR(191) NULL,
    `vehicles` VARCHAR(191) NULL,

    UNIQUE INDEX `FleetClient_stationId_code_key`(`stationId`, `code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FleetInvoice` (
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `reference` VARCHAR(191) NOT NULL,
    `shiftId` VARCHAR(191) NULL,
    `vehicle` VARCHAR(191) NULL,
    `description` VARCHAR(191) NOT NULL,
    `gross` INTEGER NOT NULL,
    `discount` INTEGER NOT NULL DEFAULT 0,
    `total` INTEGER NOT NULL,
    `issuedAt` DATETIME(3) NOT NULL,
    `recordedBy` VARCHAR(191) NOT NULL,

    INDEX `FleetInvoice_stationId_issuedAt_idx`(`stationId`, `issuedAt`),
    INDEX `FleetInvoice_shiftId_idx`(`shiftId`),
    UNIQUE INDEX `FleetInvoice_stationId_reference_key`(`stationId`, `reference`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FleetPayment` (
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `invoiceId` VARCHAR(191) NOT NULL,
    `reference` VARCHAR(191) NOT NULL,
    `method` VARCHAR(191) NOT NULL,
    `amount` INTEGER NOT NULL,
    `paidAt` DATETIME(3) NOT NULL,
    `recordedBy` VARCHAR(191) NOT NULL,

    INDEX `FleetPayment_stationId_paidAt_idx`(`stationId`, `paidAt`),
    INDEX `FleetPayment_invoiceId_idx`(`invoiceId`),
    UNIQUE INDEX `FleetPayment_stationId_reference_key`(`stationId`, `reference`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `DailyPumpReading` (
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `pumpId` VARCHAR(191) NOT NULL,
    `day` VARCHAR(191) NOT NULL,
    `opening` DECIMAL(14, 3) NOT NULL,
    `closing` DECIMAL(14, 3) NOT NULL,
    `litres` DECIMAL(14, 3) NOT NULL,
    `recordedBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `DailyPumpReading_stationId_day_idx`(`stationId`, `day`),
    INDEX `DailyPumpReading_pumpId_idx`(`pumpId`),
    UNIQUE INDEX `DailyPumpReading_stationId_pumpId_day_key`(`stationId`, `pumpId`, `day`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FuelTankReading` (
    `opening` DECIMAL(14, 3) NULL,
    `received` DECIMAL(14, 3) NULL,
    `dispensed` DECIMAL(14, 3) NULL,
    `expected` DECIMAL(14, 3) NULL,
    `variance` DECIMAL(14, 3) NULL,
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `tank` VARCHAR(191) NOT NULL,
    `fuelType` VARCHAR(191) NOT NULL,
    `day` VARCHAR(191) NOT NULL,
    `litres` DECIMAL(14, 3) NOT NULL,
    `note` VARCHAR(191) NULL,
    `recordedBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `FuelTankReading_stationId_day_idx`(`stationId`, `day`),
    UNIQUE INDEX `FuelTankReading_stationId_tank_day_key`(`stationId`, `tank`, `day`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `StationTransaction` ADD CONSTRAINT `StationTransaction_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetClient` ADD CONSTRAINT `FleetClient_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetInvoice` ADD CONSTRAINT `FleetInvoice_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetInvoice` ADD CONSTRAINT `FleetInvoice_recordedBy_fkey` FOREIGN KEY (`recordedBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetInvoice` ADD CONSTRAINT `FleetInvoice_clientId_fkey` FOREIGN KEY (`clientId`) REFERENCES `FleetClient`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetInvoice` ADD CONSTRAINT `FleetInvoice_shiftId_fkey` FOREIGN KEY (`shiftId`) REFERENCES `StationFuelShift`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetPayment` ADD CONSTRAINT `FleetPayment_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetPayment` ADD CONSTRAINT `FleetPayment_recordedBy_fkey` FOREIGN KEY (`recordedBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetPayment` ADD CONSTRAINT `FleetPayment_invoiceId_fkey` FOREIGN KEY (`invoiceId`) REFERENCES `FleetInvoice`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DailyPumpReading` ADD CONSTRAINT `DailyPumpReading_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DailyPumpReading` ADD CONSTRAINT `DailyPumpReading_recordedBy_fkey` FOREIGN KEY (`recordedBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DailyPumpReading` ADD CONSTRAINT `DailyPumpReading_pumpId_fkey` FOREIGN KEY (`pumpId`) REFERENCES `StationPump`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FuelTankReading` ADD CONSTRAINT `FuelTankReading_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FuelTankReading` ADD CONSTRAINT `FuelTankReading_recordedBy_fkey` FOREIGN KEY (`recordedBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

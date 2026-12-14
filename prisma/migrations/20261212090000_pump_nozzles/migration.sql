-- CreateTable
CREATE TABLE `PumpNozzle` (
    `archivedAt` DATETIME(3) NULL,
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `pumpId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `fuelType` VARCHAR(191) NOT NULL,
    `lastMeter` DECIMAL(14, 3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `PumpNozzle_stationId_idx`(`stationId`),
    UNIQUE INDEX `PumpNozzle_pumpId_name_key`(`pumpId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StationFuelShiftNozzle` (
    `id` VARCHAR(191) NOT NULL,
    `shiftId` VARCHAR(191) NOT NULL,
    `nozzleId` VARCHAR(191) NOT NULL,
    `nozzleName` VARCHAR(191) NOT NULL,
    `fuelType` VARCHAR(191) NOT NULL,
    `price` INTEGER NOT NULL,
    `expectedOpening` DECIMAL(14, 3) NULL,
    `meterOpening` DECIMAL(14, 3) NULL,
    `meterClosing` DECIMAL(14, 3) NULL,
    `millilitres` INTEGER NULL,
    `expected` INTEGER NULL,
    `gapNote` VARCHAR(300) NULL,

    INDEX `StationFuelShiftNozzle_nozzleId_idx`(`nozzleId`),
    UNIQUE INDEX `StationFuelShiftNozzle_shiftId_nozzleId_key`(`shiftId`, `nozzleId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AlterTable
ALTER TABLE `StationFuelShift` MODIFY `price` INTEGER NULL;

-- AlterTable
ALTER TABLE `StationFuelCloseout` ADD COLUMN `nozzles` JSON NULL;

-- AlterTable
ALTER TABLE `DailyPumpReading` ADD COLUMN `nozzleId` VARCHAR(191) NULL;

-- Backfill one nozzle per existing pump, carrying the last reconciled closing meter
INSERT INTO `PumpNozzle` (`id`, `stationId`, `pumpId`, `name`, `fuelType`, `archivedAt`, `lastMeter`)
SELECT CONCAT('n1_', p.`id`), p.`stationId`, p.`id`, 'N1', p.`fuelType`, p.`archivedAt`,
    (SELECT s.`meterClosing` FROM `StationFuelShift` s
     WHERE s.`pumpId` = p.`id` AND s.`voidedAt` IS NULL AND s.`reconciledAt` IS NOT NULL AND s.`meterClosing` IS NOT NULL
     ORDER BY s.`endedAt` DESC LIMIT 1)
FROM `StationPump` p;

UPDATE `DailyPumpReading` SET `nozzleId` = CONCAT('n1_', `pumpId`);

-- CreateIndex
CREATE UNIQUE INDEX `DailyPumpReading_stationId_nozzleId_day_key` ON `DailyPumpReading`(`stationId`, `nozzleId`, `day`);

-- DropIndex
DROP INDEX `DailyPumpReading_stationId_pumpId_day_key` ON `DailyPumpReading`;

-- AddForeignKey
ALTER TABLE `PumpNozzle` ADD CONSTRAINT `PumpNozzle_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PumpNozzle` ADD CONSTRAINT `PumpNozzle_pumpId_fkey` FOREIGN KEY (`pumpId`) REFERENCES `StationPump`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationFuelShiftNozzle` ADD CONSTRAINT `StationFuelShiftNozzle_shiftId_fkey` FOREIGN KEY (`shiftId`) REFERENCES `StationFuelShift`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationFuelShiftNozzle` ADD CONSTRAINT `StationFuelShiftNozzle_nozzleId_fkey` FOREIGN KEY (`nozzleId`) REFERENCES `PumpNozzle`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DailyPumpReading` ADD CONSTRAINT `DailyPumpReading_nozzleId_fkey` FOREIGN KEY (`nozzleId`) REFERENCES `PumpNozzle`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

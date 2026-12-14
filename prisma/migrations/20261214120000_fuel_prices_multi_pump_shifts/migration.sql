-- CreateTable
CREATE TABLE `FuelPrice` (
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `fuelType` VARCHAR(191) NOT NULL,
    `price` INTEGER NOT NULL,
    `effectiveFrom` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `setBy` VARCHAR(191) NOT NULL,
    `note` VARCHAR(190) NULL,

    INDEX `FuelPrice_stationId_fuelType_effectiveFrom_idx`(`stationId`, `fuelType`, `effectiveFrom`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- A shift can now cover several pumps; its pumps come from its nozzle lines
ALTER TABLE `StationFuelShift` MODIFY `pumpId` VARCHAR(191) NULL;

ALTER TABLE `StationFuelShiftNozzle` ADD COLUMN `pumpId` VARCHAR(191) NULL, ADD COLUMN `pumpName` VARCHAR(191) NULL;

UPDATE `StationFuelShiftNozzle` l
JOIN `PumpNozzle` n ON n.`id` = l.`nozzleId`
JOIN `StationPump` p ON p.`id` = n.`pumpId`
SET l.`pumpId` = p.`id`, l.`pumpName` = p.`name`;

ALTER TABLE `StationFuelShiftNozzle` MODIFY `pumpId` VARCHAR(191) NOT NULL, MODIFY `pumpName` VARCHAR(191) NOT NULL;

-- Nozzles take their pump's fuel type
UPDATE `PumpNozzle` n JOIN `StationPump` p ON p.`id` = n.`pumpId` SET n.`fuelType` = p.`fuelType`;

-- CreateIndex
CREATE INDEX `StationFuelShiftNozzle_pumpId_idx` ON `StationFuelShiftNozzle`(`pumpId`);

-- AddForeignKey
ALTER TABLE `StationFuelShiftNozzle` ADD CONSTRAINT `StationFuelShiftNozzle_pumpId_fkey` FOREIGN KEY (`pumpId`) REFERENCES `StationPump`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FuelPrice` ADD CONSTRAINT `FuelPrice_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FuelPrice` ADD CONSTRAINT `FuelPrice_setBy_fkey` FOREIGN KEY (`setBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

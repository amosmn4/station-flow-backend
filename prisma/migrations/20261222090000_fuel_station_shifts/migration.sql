-- AlterTable
ALTER TABLE `Employee` ADD COLUMN `nationalId` VARCHAR(20) NULL,
    ADD COLUMN `staffNo` VARCHAR(40) NULL;

-- AlterTable
ALTER TABLE `PumpNozzle` ADD COLUMN `lastCash` DECIMAL(16, 2) NULL,
    ADD COLUMN `lastManual` INTEGER NULL;

-- AlterTable
ALTER TABLE `FleetClient` ADD COLUMN `contactName` VARCHAR(120) NULL,
    ADD COLUMN `creditLimit` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `kraPin` VARCHAR(20) NULL;

-- AlterTable
ALTER TABLE `FleetInvoice` ADD COLUMN `stationShiftId` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `StationShift` (
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `number` INTEGER NOT NULL,
    `day` VARCHAR(10) NOT NULL,
    `label` VARCHAR(40) NOT NULL,
    `startsAt` DATETIME(3) NOT NULL,
    `endsAt` DATETIME(3) NOT NULL,
    `openedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `openedBy` VARCHAR(191) NOT NULL,
    `closedAt` DATETIME(3) NULL,
    `closedBy` VARCHAR(191) NULL,
    `prices` JSON NOT NULL,
    `crew` JSON NOT NULL,
    `draft` JSON NULL,

    INDEX `StationShift_stationId_day_idx`(`stationId`, `day`),
    INDEX `StationShift_stationId_closedAt_idx`(`stationId`, `closedAt`),
    UNIQUE INDEX `StationShift_stationId_number_key`(`stationId`, `number`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StationShiftNozzle` (
    `id` VARCHAR(191) NOT NULL,
    `shiftId` VARCHAR(191) NOT NULL,
    `nozzleId` VARCHAR(191) NOT NULL,
    `pumpId` VARCHAR(191) NOT NULL,
    `pumpName` VARCHAR(191) NOT NULL,
    `nozzleName` VARCHAR(191) NOT NULL,
    `fuelType` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `staffName` VARCHAR(191) NOT NULL,
    `price` INTEGER NOT NULL,
    `openElectronic` DECIMAL(14, 2) NOT NULL,
    `openCash` DECIMAL(16, 2) NOT NULL,
    `openManual` INTEGER NOT NULL,
    `closeElectronic` DECIMAL(14, 2) NULL,
    `closeCash` DECIMAL(16, 2) NULL,
    `closeManual` INTEGER NULL,
    `litres` DECIMAL(14, 2) NULL,
    `amount` INTEGER NULL,

    INDEX `StationShiftNozzle_nozzleId_idx`(`nozzleId`),
    UNIQUE INDEX `StationShiftNozzle_shiftId_nozzleId_key`(`shiftId`, `nozzleId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StationShiftTank` (
    `id` VARCHAR(191) NOT NULL,
    `shiftId` VARCHAR(191) NOT NULL,
    `tankId` VARCHAR(191) NOT NULL,
    `tankName` VARCHAR(191) NOT NULL,
    `fuelType` VARCHAR(191) NOT NULL,
    `opening` DECIMAL(14, 2) NOT NULL,
    `received` DECIMAL(14, 2) NOT NULL,
    `dipCm` DECIMAL(8, 1) NULL,
    `closing` DECIMAL(14, 2) NOT NULL,
    `sold` DECIMAL(14, 2) NOT NULL,

    INDEX `StationShiftTank_tankId_idx`(`tankId`),
    UNIQUE INDEX `StationShiftTank_shiftId_tankId_key`(`shiftId`, `tankId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StationShiftSettlement` (
    `id` VARCHAR(191) NOT NULL,
    `shiftId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `staffName` VARCHAR(191) NOT NULL,
    `pumps` VARCHAR(191) NOT NULL,
    `expected` INTEGER NOT NULL,
    `cash` INTEGER NOT NULL,
    `mpesa` INTEGER NOT NULL,
    `bank` INTEGER NOT NULL,
    `discount` INTEGER NOT NULL,
    `returns` INTEGER NOT NULL,
    `internalUse` INTEGER NOT NULL,
    `invoices` INTEGER NOT NULL,
    `charged` INTEGER NOT NULL,

    INDEX `StationShiftSettlement_employeeId_idx`(`employeeId`),
    UNIQUE INDEX `StationShiftSettlement_shiftId_employeeId_key`(`shiftId`, `employeeId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StationShiftAdjustment` (
    `id` VARCHAR(191) NOT NULL,
    `shiftId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `staffName` VARCHAR(191) NOT NULL,
    `fuelType` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(20) NOT NULL,
    `litres` DECIMAL(14, 2) NOT NULL,
    `value` INTEGER NOT NULL,
    `note` VARCHAR(190) NULL,

    INDEX `StationShiftAdjustment_shiftId_idx`(`shiftId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FuelTank` (
    `archivedAt` DATETIME(3) NULL,
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `fuelType` VARCHAR(191) NOT NULL,
    `capacity` DECIMAL(14, 2) NOT NULL,
    `stock` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `FuelTank_stationId_name_key`(`stationId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FuelSupplier` (
    `archivedAt` DATETIME(3) NULL,
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `kraPin` VARCHAR(20) NOT NULL,
    `regNo` VARCHAR(60) NULL,
    `epraLicence` VARCHAR(60) NULL,
    `contactName` VARCHAR(120) NULL,
    `phone` VARCHAR(40) NULL,
    `email` VARCHAR(190) NULL,
    `address` VARCHAR(190) NULL,
    `fuels` VARCHAR(60) NOT NULL DEFAULT '',
    `transportMode` VARCHAR(20) NOT NULL DEFAULT 'supplier',
    `transporterName` VARCHAR(120) NULL,
    `transporterPhone` VARCHAR(40) NULL,
    `transporterPin` VARCHAR(20) NULL,
    `transportRate` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `FuelSupplier_stationId_kraPin_key`(`stationId`, `kraPin`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FuelPurchase` (
    `voidedAt` DATETIME(3) NULL,
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `supplierId` VARCHAR(191) NOT NULL,
    `tankId` VARCHAR(191) NOT NULL,
    `fuelType` VARCHAR(191) NOT NULL,
    `reference` VARCHAR(60) NOT NULL,
    `day` VARCHAR(10) NOT NULL,
    `ordered` DECIMAL(14, 2) NOT NULL,
    `received` DECIMAL(14, 2) NOT NULL,
    `costPerLitre` INTEGER NOT NULL,
    `value` INTEGER NOT NULL,
    `transportMode` VARCHAR(20) NOT NULL,
    `transporterName` VARCHAR(120) NULL,
    `transportCost` INTEGER NOT NULL DEFAULT 0,
    `truck` VARCHAR(120) NULL,
    `paidAt` DATETIME(3) NULL,
    `stationShiftId` VARCHAR(191) NULL,
    `recordedBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `FuelPurchase_stationId_day_idx`(`stationId`, `day`),
    INDEX `FuelPurchase_stationShiftId_idx`(`stationShiftId`),
    UNIQUE INDEX `FuelPurchase_stationId_reference_key`(`stationId`, `reference`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StaffRecovery` (
    `id` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `amount` INTEGER NOT NULL,
    `day` VARCHAR(10) NOT NULL,
    `note` VARCHAR(190) NULL,
    `recordedBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `StaffRecovery_stationId_day_idx`(`stationId`, `day`),
    INDEX `StaffRecovery_employeeId_idx`(`employeeId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `Employee_stationId_staffNo_key` ON `Employee`(`stationId`, `staffNo`);

-- CreateIndex
CREATE INDEX `FleetInvoice_stationShiftId_idx` ON `FleetInvoice`(`stationShiftId`);

-- AddForeignKey
ALTER TABLE `FleetInvoice` ADD CONSTRAINT `FleetInvoice_stationShiftId_fkey` FOREIGN KEY (`stationShiftId`) REFERENCES `StationShift`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationShift` ADD CONSTRAINT `StationShift_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationShift` ADD CONSTRAINT `StationShift_openedBy_fkey` FOREIGN KEY (`openedBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationShift` ADD CONSTRAINT `StationShift_closedBy_fkey` FOREIGN KEY (`closedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationShiftNozzle` ADD CONSTRAINT `StationShiftNozzle_shiftId_fkey` FOREIGN KEY (`shiftId`) REFERENCES `StationShift`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationShiftNozzle` ADD CONSTRAINT `StationShiftNozzle_nozzleId_fkey` FOREIGN KEY (`nozzleId`) REFERENCES `PumpNozzle`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationShiftTank` ADD CONSTRAINT `StationShiftTank_shiftId_fkey` FOREIGN KEY (`shiftId`) REFERENCES `StationShift`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationShiftTank` ADD CONSTRAINT `StationShiftTank_tankId_fkey` FOREIGN KEY (`tankId`) REFERENCES `FuelTank`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationShiftSettlement` ADD CONSTRAINT `StationShiftSettlement_shiftId_fkey` FOREIGN KEY (`shiftId`) REFERENCES `StationShift`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationShiftSettlement` ADD CONSTRAINT `StationShiftSettlement_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationShiftAdjustment` ADD CONSTRAINT `StationShiftAdjustment_shiftId_fkey` FOREIGN KEY (`shiftId`) REFERENCES `StationShift`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FuelTank` ADD CONSTRAINT `FuelTank_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FuelSupplier` ADD CONSTRAINT `FuelSupplier_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FuelPurchase` ADD CONSTRAINT `FuelPurchase_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FuelPurchase` ADD CONSTRAINT `FuelPurchase_supplierId_fkey` FOREIGN KEY (`supplierId`) REFERENCES `FuelSupplier`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FuelPurchase` ADD CONSTRAINT `FuelPurchase_tankId_fkey` FOREIGN KEY (`tankId`) REFERENCES `FuelTank`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FuelPurchase` ADD CONSTRAINT `FuelPurchase_stationShiftId_fkey` FOREIGN KEY (`stationShiftId`) REFERENCES `StationShift`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FuelPurchase` ADD CONSTRAINT `FuelPurchase_recordedBy_fkey` FOREIGN KEY (`recordedBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StaffRecovery` ADD CONSTRAINT `StaffRecovery_stationId_fkey` FOREIGN KEY (`stationId`) REFERENCES `Station`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StaffRecovery` ADD CONSTRAINT `StaffRecovery_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StaffRecovery` ADD CONSTRAINT `StaffRecovery_recordedBy_fkey` FOREIGN KEY (`recordedBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;


-- AlterTable
ALTER TABLE `User` ADD COLUMN `passwordVersion` INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE `StaffPumpAssignment` (
    `employeeId` VARCHAR(191) NOT NULL,
    `pumpId` VARCHAR(191) NOT NULL,

    INDEX `StaffPumpAssignment_pumpId_idx`(`pumpId`),
    PRIMARY KEY (`employeeId`, `pumpId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `StaffPumpAssignment` ADD CONSTRAINT `StaffPumpAssignment_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StaffPumpAssignment` ADD CONSTRAINT `StaffPumpAssignment_pumpId_fkey` FOREIGN KEY (`pumpId`) REFERENCES `StationPump`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

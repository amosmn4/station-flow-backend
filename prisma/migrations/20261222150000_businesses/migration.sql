-- DropIndex
DROP INDEX `AccessRole_key_key` ON `AccessRole`;

-- DropIndex
DROP INDEX `AccessRole_name_key` ON `AccessRole`;

-- AlterTable
ALTER TABLE `Station` ADD COLUMN `businessId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `User` ADD COLUMN `businessId` VARCHAR(191) NULL,
    MODIFY `activeRole` ENUM('Admin', 'Manager', 'SystemAdmin') NOT NULL;

-- AlterTable
ALTER TABLE `StationShiftSettlement` ADD COLUMN `expenses` INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE `StationShiftAdjustment` ADD COLUMN `category` VARCHAR(40) NULL;

-- AlterTable
ALTER TABLE `AccessRole` ADD COLUMN `businessId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `BusinessProfile` ADD COLUMN `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    ADD COLUMN `status` VARCHAR(20) NOT NULL DEFAULT 'Active',
    ALTER COLUMN `id` DROP DEFAULT;

-- CreateIndex
CREATE INDEX `Station_businessId_idx` ON `Station`(`businessId`);

-- CreateIndex
CREATE INDEX `User_businessId_idx` ON `User`(`businessId`);

-- CreateIndex
CREATE UNIQUE INDEX `AccessRole_businessId_key_key` ON `AccessRole`(`businessId`, `key`);

-- CreateIndex
CREATE UNIQUE INDEX `AccessRole_businessId_name_key` ON `AccessRole`(`businessId`, `name`);

-- AddForeignKey
ALTER TABLE `Station` ADD CONSTRAINT `Station_businessId_fkey` FOREIGN KEY (`businessId`) REFERENCES `BusinessProfile`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `User` ADD CONSTRAINT `User_businessId_fkey` FOREIGN KEY (`businessId`) REFERENCES `BusinessProfile`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AccessRole` ADD CONSTRAINT `AccessRole_businessId_fkey` FOREIGN KEY (`businessId`) REFERENCES `BusinessProfile`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;


-- Existing stations, users and roles join one business the owner can rename.
INSERT INTO `BusinessProfile` (`id`, `name`, `ownerId`, `status`, `createdAt`, `updatedAt`)
SELECT 'business', 'My business', (SELECT `id` FROM `User` WHERE `activeRole` = 'Admin' ORDER BY `lastLogin` DESC LIMIT 1), 'Active', CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM `BusinessProfile` WHERE `id` = 'business')
  AND (EXISTS (SELECT 1 FROM `Station`) OR EXISTS (SELECT 1 FROM `User`));
UPDATE `Station` SET `businessId` = 'business' WHERE `businessId` IS NULL AND EXISTS (SELECT 1 FROM `BusinessProfile` WHERE `id` = 'business');
UPDATE `User` SET `businessId` = 'business' WHERE `businessId` IS NULL AND `activeRole` <> 'SystemAdmin' AND EXISTS (SELECT 1 FROM `BusinessProfile` WHERE `id` = 'business');
UPDATE `AccessRole` SET `businessId` = 'business' WHERE `businessId` IS NULL AND EXISTS (SELECT 1 FROM `BusinessProfile` WHERE `id` = 'business');

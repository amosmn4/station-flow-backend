-- AlterTable
ALTER TABLE `User` ADD COLUMN `allStations` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `roleId` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `AccessRole` (
    `id` VARCHAR(191) NOT NULL,
    `key` VARCHAR(30) NULL,
    `name` VARCHAR(60) NOT NULL,
    `description` VARCHAR(190) NULL,
    `permissions` JSON NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `archivedAt` DATETIME(3) NULL,

    UNIQUE INDEX `AccessRole_key_key`(`key`),
    UNIQUE INDEX `AccessRole_name_key`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `BusinessProfile` (
    `id` VARCHAR(191) NOT NULL DEFAULT 'business',
    `name` VARCHAR(120) NOT NULL,
    `kraPin` VARCHAR(20) NULL,
    `regNo` VARCHAR(60) NULL,
    `phone` VARCHAR(60) NULL,
    `email` VARCHAR(190) NULL,
    `address` VARCHAR(190) NULL,
    `ownerId` VARCHAR(191) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `User_roleId_idx` ON `User`(`roleId`);

-- AddForeignKey
ALTER TABLE `User` ADD CONSTRAINT `User_roleId_fkey` FOREIGN KEY (`roleId`) REFERENCES `AccessRole`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;


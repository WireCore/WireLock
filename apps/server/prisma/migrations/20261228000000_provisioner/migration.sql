-- Edited by hand: `memberId` is `ascii_bin`.

-- AlterTable
ALTER TABLE `Member` ADD COLUMN `service` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `Provisioner` (
    `organizationId` VARCHAR(191) NOT NULL,
    `memberId` CHAR(22) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `tokenHash` BINARY(32) NOT NULL,
    `expiresAt` DATETIME(3) NULL,
    `tag` VARCHAR(64) NULL,
    `seenAt` DATETIME(3) NULL,

    UNIQUE INDEX `Provisioner_memberId_key`(`memberId`),
    UNIQUE INDEX `Provisioner_tokenHash_key`(`tokenHash`),
    PRIMARY KEY (`organizationId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Provisioner` ADD CONSTRAINT `Provisioner_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

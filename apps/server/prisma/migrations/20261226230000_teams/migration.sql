-- Edited by hand: every `CHAR(22)`, `teamId`, `Team.id` and `granteeId` is `ascii_bin`,
-- and `KeyRequest` gets its foreign key back.

-- DropForeignKey
ALTER TABLE `TeamMember` DROP FOREIGN KEY `TeamMember_teamId_fkey`;

-- DropForeignKey
ALTER TABLE `KeyRequest` DROP FOREIGN KEY `KeyRequest_organizationId_fkey`;

-- DropIndex
DROP INDEX `KeyRequest_organizationId_kind_memberId_vaultId_keyId_key` ON `KeyRequest`;

-- AlterTable
ALTER TABLE `Team` MODIFY `id` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL;

-- AlterTable
ALTER TABLE `TeamMember` MODIFY `teamId` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL;

-- AlterTable
ALTER TABLE `InstanceInvite` ADD COLUMN `teamId` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NULL;

-- AlterTable
ALTER TABLE `KeyRequest` ADD COLUMN `teamId` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '';

-- CreateTable
CREATE TABLE `TeamKey` (
    `teamId` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `keyId` INTEGER NOT NULL,
    `publicKey` VARCHAR(64) NOT NULL,
    `stale` BOOLEAN NOT NULL DEFAULT false,

    PRIMARY KEY (`teamId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TeamKeyGrant` (
    `teamId` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `keyId` INTEGER NOT NULL,
    `granteeType` VARCHAR(16) NOT NULL,
    `granteeId` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `from` VARCHAR(64) NOT NULL,
    `wrap` TEXT NOT NULL,

    INDEX `TeamKeyGrant_granteeType_granteeId_idx`(`granteeType`, `granteeId`),
    PRIMARY KEY (`teamId`, `keyId`, `granteeType`, `granteeId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `KeyRequest_organizationId_kind_memberId_vaultId_teamId_keyId_key` ON `KeyRequest`(`organizationId`, `kind`, `memberId`, `vaultId`, `teamId`, `keyId`);

-- AddForeignKey
ALTER TABLE `InstanceInvite` ADD CONSTRAINT `InstanceInvite_teamId_fkey` FOREIGN KEY (`teamId`) REFERENCES `Team`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `KeyRequest` ADD CONSTRAINT `KeyRequest_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TeamMember` ADD CONSTRAINT `TeamMember_teamId_fkey` FOREIGN KEY (`teamId`) REFERENCES `Team`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TeamKey` ADD CONSTRAINT `TeamKey_teamId_fkey` FOREIGN KEY (`teamId`) REFERENCES `Team`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TeamKeyGrant` ADD CONSTRAINT `TeamKeyGrant_teamId_fkey` FOREIGN KEY (`teamId`) REFERENCES `Team`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

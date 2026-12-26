-- Edited by hand: every `CHAR(22)` is `ascii_bin`.

-- AlterTable
ALTER TABLE `Member` ADD COLUMN `lastKeyId` INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE `MembershipKey` (
    `memberId` CHAR(22) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `keyId` INTEGER NOT NULL,
    `publicKey` VARCHAR(64) NOT NULL,
    `wrap` TEXT NOT NULL,
    `pins` MEDIUMTEXT NULL,
    `pinsRevision` INTEGER NOT NULL DEFAULT 0,

    PRIMARY KEY (`memberId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OrgKey` (
    `organizationId` VARCHAR(191) NOT NULL,
    `keyId` INTEGER NOT NULL,
    `publicKey` VARCHAR(64) NOT NULL,
    `stale` BOOLEAN NOT NULL DEFAULT false,
    `adminsSeeAll` BOOLEAN NOT NULL DEFAULT true,

    PRIMARY KEY (`organizationId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OrgKeyGrant` (
    `organizationId` VARCHAR(191) NOT NULL,
    `keyId` INTEGER NOT NULL,
    `memberId` CHAR(22) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `from` VARCHAR(64) NOT NULL,
    `wrap` TEXT NOT NULL,

    INDEX `OrgKeyGrant_memberId_idx`(`memberId`),
    PRIMARY KEY (`organizationId`, `keyId`, `memberId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `KeyRequest` (
    `id` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(16) NOT NULL,
    `organizationId` VARCHAR(191) NOT NULL,
    `memberId` CHAR(22) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
    `vaultId` CHAR(22) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
    `keyId` INTEGER NOT NULL,

    UNIQUE INDEX `KeyRequest_organizationId_kind_memberId_vaultId_keyId_key`(`organizationId`, `kind`, `memberId`, `vaultId`, `keyId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `MembershipKey` ADD CONSTRAINT `MembershipKey_memberId_fkey` FOREIGN KEY (`memberId`) REFERENCES `Member`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OrgKey` ADD CONSTRAINT `OrgKey_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OrgKeyGrant` ADD CONSTRAINT `OrgKeyGrant_memberId_fkey` FOREIGN KEY (`memberId`) REFERENCES `Member`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `KeyRequest` ADD CONSTRAINT `KeyRequest_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;


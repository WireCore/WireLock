-- Edited by hand: every `CHAR(22)` and `granteeId` is `ascii_bin`.

-- DropForeignKey
ALTER TABLE `Vault` DROP FOREIGN KEY `Vault_userId_fkey`;

-- AlterTable
ALTER TABLE `Item` ADD COLUMN `kv` INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE `Vault` ADD COLUMN `exposedAt` DATETIME(3) NULL,
    ADD COLUMN `keyStale` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `keyVersion` INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN `organizationId` VARCHAR(191) NULL,
    MODIFY `userId` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `VaultGrant` (
    `vaultId` CHAR(22) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `granteeType` VARCHAR(16) NOT NULL,
    `granteeId` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `right` VARCHAR(16) NOT NULL,
    `from` VARCHAR(64) NOT NULL,
    `wrap` TEXT NOT NULL,
    `keyVersion` INTEGER NOT NULL,

    INDEX `VaultGrant_granteeType_granteeId_idx`(`granteeType`, `granteeId`),
    PRIMARY KEY (`vaultId`, `granteeType`, `granteeId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `Vault_organizationId_idx` ON `Vault`(`organizationId`);

-- AddForeignKey
ALTER TABLE `Vault` ADD CONSTRAINT `Vault_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Vault` ADD CONSTRAINT `Vault_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `VaultGrant` ADD CONSTRAINT `VaultGrant_vaultId_fkey` FOREIGN KEY (`vaultId`) REFERENCES `Vault`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

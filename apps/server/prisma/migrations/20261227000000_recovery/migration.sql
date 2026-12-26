-- Edited by hand: every `CHAR(22)` is `ascii_bin`. All that is sealed to a user key so far
-- is sealed to its first one, `keyId` 1.

-- AlterTable: what is open gets `keyId` 0, which no key has, so it has to be proven again.
ALTER TABLE `KeyChallenge` ADD COLUMN `keyId` INTEGER NOT NULL;

-- AlterTable
ALTER TABLE `SessionKeyProof` DROP PRIMARY KEY,
    ADD COLUMN `keyId` INTEGER NOT NULL,
    ADD PRIMARY KEY (`sessionId`, `keyId`);

-- AlterTable
ALTER TABLE `Vault` ADD COLUMN `userKeyId` INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE `MembershipKey` ADD COLUMN `escrowed` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `recoveryOrgKeyId` INTEGER NULL,
    ADD COLUMN `recoveryWrap` TEXT NULL,
    ADD COLUMN `releasedBy` VARCHAR(64) NULL,
    ADD COLUMN `userKeyId` INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE `OrgKey` ADD COLUMN `recovery` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `InactiveKeys` (
    `userId` VARCHAR(191) NOT NULL,
    `keyId` INTEGER NOT NULL,
    `state` VARCHAR(16) NOT NULL,
    `record` JSON NOT NULL,
    `sessionId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`userId`, `keyId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `RecoveryRequest` (
    `id` VARCHAR(191) NOT NULL,
    `organizationId` VARCHAR(191) NOT NULL,
    `memberId` CHAR(22) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `userKeyId` INTEGER NOT NULL,
    `membershipKeyId` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `RecoveryRequest_memberId_key`(`memberId`),
    INDEX `RecoveryRequest_organizationId_idx`(`organizationId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `InactiveKeys` ADD CONSTRAINT `InactiveKeys_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `UserKeys`(`userId`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `RecoveryRequest` ADD CONSTRAINT `RecoveryRequest_memberId_fkey` FOREIGN KEY (`memberId`) REFERENCES `MembershipKey`(`memberId`) ON DELETE CASCADE ON UPDATE CASCADE;

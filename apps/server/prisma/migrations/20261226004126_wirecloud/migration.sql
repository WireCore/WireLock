-- Edited by hand: ids of WireCloud and values that are compared exactly are `ascii_bin`.

-- AlterTable
ALTER TABLE `User` ADD COLUMN `accessEndedAt` DATETIME(3) NULL,
    ADD COLUMN `privateAccess` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `Organization` (
    `id` VARCHAR(191) NOT NULL,
    `name` TEXT NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Member` (
    `organizationId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `role` VARCHAR(16) NOT NULL,

    INDEX `Member_userId_idx`(`userId`),
    PRIMARY KEY (`organizationId`, `userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Team` (
    `id` VARCHAR(191) NOT NULL,
    `organizationId` VARCHAR(191) NOT NULL,
    `name` TEXT NOT NULL,

    INDEX `Team_organizationId_idx`(`organizationId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TeamMember` (
    `teamId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,

    INDEX `TeamMember_userId_idx`(`userId`),
    PRIMARY KEY (`teamId`, `userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ExternalRef` (
    `issuer` VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `kind` VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `externalId` VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `localId` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,

    INDEX `ExternalRef_kind_localId_idx`(`kind`, `localId`),
    PRIMARY KEY (`issuer`, `kind`, `externalId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Suspension` (
    `ownerKey` VARCHAR(193) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,

    PRIMARY KEY (`ownerKey`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PlanLimit` (
    `ownerKey` VARCHAR(193) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `planKey` VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `limits` JSON NOT NULL,

    PRIMARY KEY (`ownerKey`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ContractEvent` (
    `issuer` VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `eventId` VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `scopeKey` VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `sequence` BIGINT NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ContractEvent_issuer_scopeKey_sequence_idx`(`issuer`, `scopeKey`, `sequence`),
    INDEX `ContractEvent_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`issuer`, `eventId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CloudSignIn` (
    `id` BINARY(32) NOT NULL,
    `challenge` VARCHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `redirectUri` TEXT NULL,
    `state` VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
    `userId` VARCHAR(191) NULL,

    INDEX `CloudSignIn_userId_idx`(`userId`),
    INDEX `CloudSignIn_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Member` ADD CONSTRAINT `Member_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Member` ADD CONSTRAINT `Member_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Team` ADD CONSTRAINT `Team_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TeamMember` ADD CONSTRAINT `TeamMember_teamId_fkey` FOREIGN KEY (`teamId`) REFERENCES `Team`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TeamMember` ADD CONSTRAINT `TeamMember_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CloudSignIn` ADD CONSTRAINT `CloudSignIn_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

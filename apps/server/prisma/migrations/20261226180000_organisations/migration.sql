-- Edited by hand: `Member.id` is `ascii_bin`, and existing members get one, 16
-- random bytes as base64url.

-- AlterTable
ALTER TABLE `Member` ADD COLUMN `id` CHAR(22) CHARACTER SET ascii COLLATE ascii_bin NULL,
    ADD COLUMN `restingAt` DATETIME(3) NULL;

UPDATE `Member` SET `id` = REPLACE(REPLACE(LEFT(TO_BASE64(RANDOM_BYTES(16)), 22), '+', '-'), '/', '_');

-- AlterTable
ALTER TABLE `Member` MODIFY `id` CHAR(22) CHARACTER SET ascii COLLATE ascii_bin NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX `Member_id_key` ON `Member`(`id`);

-- AlterTable
ALTER TABLE `InstanceInvite` ADD COLUMN `organizationId` VARCHAR(191) NULL,
    ADD COLUMN `role` VARCHAR(16) NULL;

-- CreateIndex
CREATE INDEX `InstanceInvite_organizationId_idx` ON `InstanceInvite`(`organizationId`);

-- AddForeignKey
ALTER TABLE `InstanceInvite` ADD CONSTRAINT `InstanceInvite_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE `AuditEvent` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `organizationId` VARCHAR(191) NOT NULL,
    `at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `actorId` VARCHAR(191) NULL,
    `action` VARCHAR(64) NOT NULL,
    `data` JSON NOT NULL,

    INDEX `AuditEvent_organizationId_id_idx`(`organizationId`, `id`),
    INDEX `AuditEvent_at_idx`(`at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

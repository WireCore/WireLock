-- Edited by hand: every `CHAR(22)` is `ascii_bin`, and entries that are there already get
-- an `editedAt`.

-- AlterTable
ALTER TABLE `Item` ADD COLUMN `editedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);

-- The time of the last change, whatever it was: `revision` is in seconds since 2026.
UPDATE `Item` SET `editedAt` = LEAST(
    `editedAt`,
    TIMESTAMPADD(SECOND, `revision`, '2026-01-01 00:00:00')
);

-- AlterTable
ALTER TABLE `MembershipKey` ADD COLUMN `stale` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `KeyVouch` (
    `id` VARCHAR(191) NOT NULL,
    `organizationId` VARCHAR(191) NOT NULL,
    `subject` CHAR(22) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `keyId` INTEGER NOT NULL,
    `recipientId` CHAR(22) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `from` VARCHAR(64) NOT NULL,
    `wrap` TEXT NOT NULL,

    UNIQUE INDEX `KeyVouch_recipientId_subject_keyId_key`(`recipientId`, `subject`, `keyId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `KeyVouch` ADD CONSTRAINT `KeyVouch_recipientId_fkey` FOREIGN KEY (`recipientId`) REFERENCES `Member`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

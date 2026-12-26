-- AlterTable
ALTER TABLE `Organization` ADD COLUMN `deletedAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `ExternalRef` ADD COLUMN `deletedAt` DATETIME(3) NULL;

-- Locked by each event of WireCloud, so that they are applied one after the other.
INSERT INTO `InstanceSetting` (`key`, `value`, `updatedAt`) VALUES ('events-lock', 'true', NOW(3));

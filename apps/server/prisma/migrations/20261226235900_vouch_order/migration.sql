-- AlterTable
ALTER TABLE `KeyVouch` ADD COLUMN `number` INTEGER NOT NULL AUTO_INCREMENT,
    ADD UNIQUE INDEX `KeyVouch_number_key`(`number`);

-- Locked by each event of WireCloud, so that they are applied one after the other.
INSERT INTO `InstanceSetting` (`key`, `value`, `updatedAt`) VALUES ('events-lock', 'true', NOW(3));

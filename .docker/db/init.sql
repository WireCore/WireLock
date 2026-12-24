-- Runs once on the first start of wirelock_db. The integration tests use their
-- own database so that they never touch development data.
CREATE DATABASE IF NOT EXISTS wirelock_test;
GRANT ALL PRIVILEGES ON wirelock_test.* TO 'wirelock'@'%';
-- `prisma migrate dev` creates and drops a shadow database of this name.
GRANT ALL PRIVILEGES ON `prisma\_migrate\_shadow\_db\_%`.* TO 'wirelock'@'%';

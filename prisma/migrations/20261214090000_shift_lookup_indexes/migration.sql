-- CreateIndex
CREATE INDEX `StationFuelShift_stationId_endedAt_idx` ON `StationFuelShift`(`stationId`, `endedAt`);

-- CreateIndex
CREATE INDEX `StationFuelShift_stationId_saleDay_idx` ON `StationFuelShift`(`stationId`, `saleDay`);

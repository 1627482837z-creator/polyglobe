-- 0002: ISS 两行轨道根数缓存表（id 固定为 1）
CREATE TABLE IF NOT EXISTS `tle_cache` (
  `id` INTEGER PRIMARY KEY NOT NULL,
  `line1` TEXT NOT NULL,
  `line2` TEXT NOT NULL,
  `fetched_at` INTEGER NOT NULL
);

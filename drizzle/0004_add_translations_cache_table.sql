-- 0004: 翻译缓存表，(item_key, lang) 复合主键
CREATE TABLE IF NOT EXISTS `translations` (
  `item_key` TEXT NOT NULL,
  `lang` TEXT NOT NULL,
  `translated_text` TEXT NOT NULL,
  `created_at` INTEGER NOT NULL,
  PRIMARY KEY (`item_key`, `lang`)
);

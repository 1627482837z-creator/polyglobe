-- Google News URL Resolver 缓存字段（2026-12-12）：
-- url_resolutions 同时作 GN 解析缓存，google_news_url 非空的行即 GN 缓存行。
ALTER TABLE url_resolutions ADD COLUMN google_news_url TEXT;
ALTER TABLE url_resolutions ADD COLUMN source_domain TEXT;
ALTER TABLE url_resolutions ADD COLUMN url_resolve_error TEXT;

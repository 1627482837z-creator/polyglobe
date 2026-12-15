# POLYGLOBE · 仅限本地的地表颜色对照试验

基线为 2faa0b37b05901091cea3f4ea2ed92d2ed5d5fd6。本地候选仅在地球容器宽度至少 640 CSS 像素时加载一张 2K 图片，窄屏保留程序化底图。一次绘制完成后覆盖原画布并重画同一套经纬网，不改颜色空间、光照、大气、夜灯、法线、粒子、新闻与视角算法。图片加载失败或尺寸不符会保留程序化底图。试验未经上线验收。

## 署名及来源

Blue Marble: Next Generation, July 2004. NASA Earth Observatory. Produced by Reto Stöckli, NASA Goddard Space Flight Center. Derived for this local trial by resizing and WebP encoding. This is a monthly composite. No NASA endorsement is implied.

- [项目和署名](https://science.nasa.gov/earth/earth-observatory/blue-marble-next-generation/)
- [无地形阴影版本目录](https://science.nasa.gov/earth/earth-observatory/blue-marble-next-generation/base-map/)
- [原始全球 JPEG](https://assets.science.nasa.gov/content/dam/science/esd/eo/images/bmng/bmng-base/july/world.200407.3x5400x2700.jpg)
- [NASA Earth Science 复用说明](https://science.nasa.gov/earth/faq/)及[媒体使用指引](https://www.nasa.gov/nasa-brand-center/images-and-media/)

原图 5400×2700，1,617,810 字节，SHA-256 为 f55226d46d27e05511f2118dc6aa24f5dbf9b6b2cddc87cc6e0e7dd067c00b11。
Sharp 0.35.5 / libwebp 1.6.0，以 Lanczos3 等比例缩至 2048×1024，WebP quality 90、effort 6。无锐化、色彩增强、地形合成或瓦片。产物 193,714 字节，SHA-256 为 13ef310ceb1a3702262a5592b0be7b31a1a9f198e7196230acdb124b85f5c860。

NASA Earth Science 表明多数材料在没有另行版权声明的情况下可复用，含商业用途。BMNG 要求标明 NASA Earth Observatory。不得暗示 NASA 对产品背书，不使用其标志，也不替第三方素材授予权利。公开发布前须让署名随产品可见并再次核对具体文件的限制。仓库旧版影像未在本试验使用。

## 回滚

本地隔离分支 audit/blue-marble-2k 的单次提交可通过 git revert 撤销。A 组重新构建基线即可。试验不需要服务端回滚。

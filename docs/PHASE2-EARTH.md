# POLYGLOBE 第二阶段 · 地球视觉

以 9c17cac 为基准。只修改 Three.js 地球、图层说明和静态资源。未合并赤纬实验、海面改色实验或修复既有海陆掩码。没有新增渲染通道或服务依赖。

## 数据和署名

- 地表沿用 [Blue Marble: Next Generation](https://science.nasa.gov/earth/earth-observatory/blue-marble-next-generation/base-map/) 2004 年 7 月合成图。NASA Earth Observatory / Reto Stöckli。海岸掩码来自 Natural Earth。
- [The Blue Marble 2002](https://science.nasa.gov/earth/earth-observatory/the-blue-marble-true-color-global-imagery-at-1km-resolution/) 的 [全球云图](https://assets.science.nasa.gov/content/dam/science/esd/eo/content-feature/bluemarble/images/cloud_combined_2048.tif)，NASA Goddard Space Flight Center / Reto Stöckli，历史合成影像。云层独立漂移仅为示意，不代表当天云况或风速。
- Black Marble 2016 灰度版，[全球 3 km 原图](https://assets.science.nasa.gov/content/dam/science/esd/eo/images/imagerecords/144000/144897/BlackMarble_2016_3km_gray.jpg)。NASA Earth Observatory，Suomi NPP VIIRS，数据 Miguel Román（NASA GSFC），处理 Joshua Stevens。显示的是卫星夜间可见光分布，可能包含非城市光源。亮度经过压缩、去低值和着色，不可用作辐射测量。
- [NASA 夜间地图目录](https://science.nasa.gov/earth/earth-observatory/earth-at-night/maps/) 和 [项目署名](https://science.nasa.gov/svs/black-marble-2016/)。
- [NASA Earth 复用说明](https://science.nasa.gov/earth/faq/) 与 [媒体指南](https://www.nasa.gov/nasa-brand-center/images-and-media/) 允许符合条件的资料用于事实展示，并须遵守单独版权和第三方权利限制。本项目无 NASA 赞助或背书，不使用其标志。保留署名，商业发布前按用途复核。

## 处理与回退

原图分别存为 cloud.tif 和 night.jpg。使用本地 Node 环境和 sharp 0.35.5，执行 `node scripts/prepare-earth-layers.cjs <原图目录>`。脚本校验原始 SHA-256，按球体 UV 循环移位 90°，改为南端首行，转灰度后离线生成两张 WebP。生产构建直接引用已提交资源，不需要 sharp 或外部下载。

| 文件 | 尺寸 | 字节 | SHA-256 |
|---|---|---:|---|
| clouds-2002.webp | 1536 × 768 | 240490 | b69c68c7e93cd6c4c69a728e3c453cb128e88e7483da3a0104e4bf01f252c545 |
| viirs-2016.webp | 2048 × 1024 | 89980 | 7b13f412b02b7a874137abf8ef56cf0c069a43ff280f292712e4f12817f4cd92 |

云和灯光以无色彩变换的单通道数据上传，含 mipmap 的两层常驻纹理理论合计约 4.17 MiB。纹理解码、画布读回和 GPU 驱动临时副本不包括在内。窄屏初始加载不请求云图，低档或拖动期间保持原有隐藏云层策略。缺图时保留地球与标记，不生成虚构灯点。日照开关关闭时禁用夜景与晨昏色。

保留按需渲染和分钟级太阳位置更新。晨昏与外晕是基于入射角、视角的近似，不是光谱散射计算。回退整阶段可在实验分支撤销本次提交，或直接使用基准 9c17cac。

# S2 · 太阳与夜灯

从 `9e4c63e` 接续 S1，客户端独立提交。沿用地球视角、UTC 时钟、单一场景与渲染循环。回滚时撤销本阶段提交即可。没有服务器调用、定时下载或数据库变更。

## 数据边界

- [NASA SVS 4907 · A Big Sunspot from Solar Cycle 24](https://science.nasa.gov/svs/a-big-sunspot-from-solar-cycle-24/) 的 [HMI 强度图第 00200 帧](https://science.nasa.gov/wp-content/uploads/2024/07/bigsunspot-hmiintensity-00200-print.jpg)。原图 1024 × 1024，2014 年 10 月 20 至 26 日的历史序列。未从序号推算单帧时间。保留画面朝向，将图像上方对齐投影天北，未精校太阳自转轴或历史 P 角。拟合图像的径向衰减后，按当前视角重新计算临边昏暗。黑子只投射到朝地半球。背面颗粒、日珥与日冕由着色器模拟。历史图不代表当前太阳活动。
- [NASA’s Goddard Space Flight Center / SDO · SVS 11072](https://svs.gsfc.nasa.gov/11072/) 的 [AIA 171 Å 伪彩影像](https://svs.gsfc.nasa.gov/vis/a010000/a011000/a011072/20121020_133100_4096_0171.jpg)。以原图印记为准，2012-10-20 13:31 UTC。实际取得的是 1280 方形图，观测档案显示 640 方形版。单独展示，不与 HMI 跨日期合成。
- 夜灯沿用 [NASA Earth Observatory，Black Marble 2016](https://assets.science.nasa.gov/content/dam/science/esd/eo/images/imagerecords/144000/144897/BlackMarble_2016_3km_gray.jpg)。Suomi NPP VIIRS，数据 Miguel Román（NASA GSFC），处理 Joshua Stevens。原图和旧版 SHA-256 相同，详见 [地球图层说明](PHASE2-EARTH.md)。夜灯含非城市光源，经过艺术调色、云层透射和海面抑制，不能作为辐射强度数据使用。

## 渲染与回退

地球开场继续走 S1 镜头。深空可见时，日面球体和日冕平面按同一视线缩放至相机距离 66，月球位于 34。计算方向时保留真实距离及视差，显示半径乘五。完全被地球挡住时关闭二者，部分遮挡沿用深度测试。太阳图层开关不改变地球日照。在地球附近观察者与地心的差异极小，模拟背面通过材质测试观察，正式镜头飞行留给后续阶段。

太阳进入深空视野才请求 HMI，桌面 1024、紧凑设备 512。避免超采样放大。打开档案才加载 AIA。失败时保留模拟日面并显示状态。夜灯根据地表档位请求 4096 × 2048 或 2048 × 1024 单通道纹理。高档请求失败时才回退到 2K。夜灯和云层采样共享经纬方向及云图偏移。日照关闭、太阳位于地平线上方或尚未揭示夜灯时不发光。沿海高亮区适当保留，避免粗海陆掩膜抹掉港口。

离线准备使用 Node 与 sharp，运行 `node scripts/prepare-solar.cjs hmi.jpg aia.jpg night.jpg`。源图均先检查哈希。生产环境只读打包后的 WebP。脚本不参与构建。

## 验收方法

1. 比较地心视角相同的东亚夜面、北美夜面及晨昏线。检查海面、沿海、城市亮核、厚云和暗部。夜灯没有独立绘制调用。
2. 固定测试 UTC 为 2026-12-19 08:40，桌面使用视角参数 `?view=23,-104,8,0&layers=00010000&moon=1&sun=1&aurora=0` 并进入深空。换为 `23,-131,8,0` 检查完全遮挡。手机使用 `6,-131,12,0` 检查说明卡避让。真实时间变化后需相应调整视角。
3. 首屏、离开视锥和完全遮挡时检查太阳资源请求。反复切换观景，确认同一渲染器、同一份日面纹理。禁用 HMI、AIA 和 4K 夜灯文件，核对模拟标识和低档回退。
4. 运行 `bun test --preload ./server/src/test-preload.ts server/src tests`、`tsc -p client` 与 `bun run build`。浏览器比较同设备、相同时钟和同一份本地新闻样本，记录模拟手机限制。

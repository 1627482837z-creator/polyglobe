# POLYGLOBE 深空环境

从“地球图层”面板切换太阳、月球与极光。点击“深空观景”可隐藏新闻界面。旧分享链接的八位图层字段不变，新链接用独立的 sun、moon 和 aurora 参数记录三个开关。

## 渲染

- 太阳默认开启，复用地表光照的 UTC 方向。着色器一次绘制日面和日冕，使用深度测试保留地球遮挡。位置与尺寸经过压缩，日面可能随视角被遮住。开关与昼夜光照独立。
- 星空是带固定种子的程序化分布，未对照真实星表。星等、色温和低亮度星带只用于构图。使用相机切平面坐标，抵消开场容器平移。一个 Points 对象，桌面 2680 个顶点，紧凑模式 1190 个。低档时暗星渐隐并移出裁剪区。
- 地球局部坐标以 +Y 指北、+Z 指向赤道与本初子午线交点。太阳方向在相邻 UTC 分钟之间按向量插值，沿用地表、云层、海洋和大气着色器。月球使用[近似天体坐标计算](https://www.aa.quae.nl/en/reken/hemelpositie.html)和该太阳方向估算可见月相。相机上方的月球为独立近侧视图，距离、尺寸、方位及朝向为展示构图，不可用于观测定位。
- 月面来自 [NASA Scientific Visualization Studio，CGI Moon Kit](https://svs.gsfc.nasa.gov/4720/)，NASA/GSFC/Arizona State University，LRO/LROC。将 lroc_color_2k.jpg 以 Lanczos 重采样为 512 × 256，WebP 质量 88。未启用月球时不请求月图。
- 通过 arrival.ts 同步星空、月球、极光、地球与 UI。所有图层复用 Globe 的渲染器、时钟、空闲休眠和释放路径。新增图层不参与拾取。

## 极光数据与限制

默认关闭。开启时浏览器直接请求 [NOAA SWPC OVATION JSON](https://services.swpc.noaa.gov/json/ovation_aurora_latest.json)。参阅 [NOAA 预报产品说明](https://www.swpc.noaa.gov/products/aurora-30-minute-forecast)。这是预报可视化，图像不是极光照片。预报值只调制相对强度。两层发射高度约 125 和 245 千米，使用绿色和暗红色示意，见 [NASA 极光颜色说明](https://science.nasa.gov/sun/auroras/)。夜侧掩模由同一太阳向量计算。

客户端检查 360 × 181 个网格点、时间、重复点和取值范围。允许观测时间最多超前 5 分钟，预报时间不得早于观测或超过当前时间 2 小时。到观测后 3 小时或预报后 1 小时中的较早时间即过期。这些都是本项目的展示保护阈值。首次请求失败或输入无效时标明“极光模拟”，显示简化磁偶极椭圆。已展示的预报过期后淡出，提示重新开启。页面内复用有效缓存和在途请求，重试间隔至少 10 分钟，6.5 秒超时，无后台轮询。网络策略或跨域限制也会触发模拟提示。

## 本地回归

使用 bun test tests/spaceEnvironment.test.ts tests/earthArrival.test.ts 检查坐标、时间、网格、图层链接、星场和开场时间轴。再以生产构建检查拖动与缩放、减少动态效果、切换图层以及打开新闻详情时的冻结底图。极光测试可用 ?view=59,-128,6,0&layers=00010000&aurora=1&moon=1，实际可见性取决于 UTC 和预报。

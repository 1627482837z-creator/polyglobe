# V1 · 影像和材质

地表使用 [NASA Blue Marble Next Generation 2004 年 7 月](https://science.nasa.gov/earth/earth-observatory/blue-marble-next-generation/base-topography-bathymetry/) 含地形和海底地形的 21600 × 10800 图像。来源为 Reto Stöckli、NASA Earth Observatory。三档 WebP 从同一原图按 Lanczos 重采样。海床色彩属于可视化表达。地形微法线来自 [Three.js 示例地球法线图](https://threejs.org/examples/textures/planets/earth_normal_2048.jpg)，使用线性采样和 0.24 强度，不改变球体几何。

每个实例按视口有效分辨率、设备内存提示、并发能力、纹理上限和各向异性能力选一档。手机默认 2K，常规桌面 4K，高分屏并满足硬件条件才选 8K。RGBA8 含 mipmaps 的地表显存理论值依次为 10.7、42.7、170.7 MiB。WebP 节省网络流量，不能等同于显存压缩。

# E1：太阳校准与薄层大气
范围仅前端地球：不新增网络请求、纹理、服务、渲染 pass 或第三方依赖；不修改云图、夜灯资产、地图、轨道或新闻数据。现有太阳 uniform 同时驱动地面晨昏、云的方向光和大气，地球旋转不移动日照在经纬度上的位置。每分钟更新并保留按需渲染。

- **E1a** `client/src/solar.ts` 使用 Meeus 第 25、28 章低阶视太阳位置，UTC 作为 UT1 近似；赤纬对照 [JPL Horizons](https://ssd.jpl.nasa.gov/horizons/)，经度对照 [USNO](https://aa.usno.navy.mil/faq/sun_approx)，是渲染用算法而非导航历。扩展了跨日、闰日、日期变更线和亚秒样本。
- **E1b** 现有大气球壳内增加轻量薄层模式：基于视线擦过球体的高度估计光程，分开 Rayleigh/Mie 衰减与相函数，结合当地太阳高度形成蓝边、窄暖色暮光及微弱夜侧轮廓。不是多重散射积分，不是实测大气。参考 [Bruneton 的物理模型说明](https://ebruneton.github.io/precomputed_atmospheric_scattering/)，无复制其实现或资产。预览只略减地表原有的 Fresnel 边缘染色；不改夜灯强度或云、地表的贴图。
- **开关与回滚**：只在地址栏加 `?atmosphere=thin` 才使用预览；删除参数恢复原壳，`?perf=1&atmosphere=thin` 可同时诊断。默认未切换。源码可单独 revert E1b，再按需 revert E1a；生产部署/回滚均另行批准。
- **开销**：预览重用现有 BackSide、深度测试与 additive pass，不增加纹理显存或 draw calls 预算；片元只在壳体上增加常数条算术、根号与指数，无循环、采样或额外后处理。太阳更新不增加刷新频率。实际帧开销须同机配对验证。
- **验收**：`bun run test`、`bun run build`；窗口/档位/主题/视角同条件比较旧壳和薄壳，截图并记录重复 10 秒拖动、缩放、聚焦及空闲帧数。薄层开启时检查 Shader 编译、标签点击/图层、晨昏方向、蓝边、低亮夜面。生产仍用原壳，本机 GPU 和安卓真机未验收前不切默认。

# HYG 4.2 · 精简星表

**来源与许可**　David Nash / Astronomy Nexus，[HYG Stellar Database v4.2](https://www.astronexus.com/projects/hyg)，[字段定义](https://www.astronexus.com/projects/hyg-details)。原星表及本目录中筛选、重新排序和量化的数据采用 [Creative Commons Attribution-ShareAlike 4.0 International](https://creativecommons.org/licenses/by-sa/4.0/) 许可。再次分发这份改编数据时，请保留署名、来源、改动说明与相同许可。应用内可从「深空观景 → 观测资料 → 恒星」查看署名。

## 生成方式

使用 [hygdata_v42.csv.gz](https://www.astronexus.com/downloads/catalogs/hygdata_v42.csv.gz)。压缩文件的 SHA-256 为 `5ca9431ff364c8002a4a3efa91b2b9296746aea1543374db4cb6b4fab049d601`。在仓库根目录运行

```sh
node scripts/prepare-star-catalogue.mjs /path/to/hygdata_v42.csv.gz
git diff -- client/src/catalogue
```

生成脚本只读本地压缩包，校验哈希、列数、角度、亮度和分档数量。构建与运行都使用已提交的数据，无需下载原始星表。

剔除太阳（id 0）和没有视星等的记录，保留视星等不高于 7.5 的条目。先按视星等升序，再按编号升序排列。每条记录占 6 字节，各分块以 Base64 编码。

| 数据块 | 视星等范围 | 记录数 | 何时使用 |
| --- | --- | ---: | --- |
| bright.ts | ≤ 6.0 | 5,070 | 新闻地球与开场 |
| faint.ts | (6.0, 6.8] | 7,425 | 首次进入深空观景 |
| deep.ts | (6.8, 7.5] | 13,296 | 非紧凑档首次进入深空观景 |

首两个字节以无符号小端整数存储 J2000 赤经，一整圈分为 65,536 份。接着两个字节同样存储赤纬，将 −90° 到 +90° 映射到 0 至 65,535。第 5 字节存储 `round((mag + 1.5) × 28)`。第 6 字节存储 `round((B−V + 0.4) × 100)`，限制在 0 至 255，缺值采用 B−V = 0.55。

## 显示边界

`starField.ts` 将星表解码成单位方向和显示参数。按 [IAU 1976 岁差模型](https://github.com/liberfa/erfa/blob/master/src/prec76.c) 将 J2000 方向转至日期平赤道坐标。以 UTC 近似模型时间，未计自行、章动、视差与光行差。星等和 B−V 控制显示亮度、大小和色调，未做绝对测光或显示器标定。星数表示可参与绘制的全天记录数，视场、遮挡和画质分档会影响实际可见数量。

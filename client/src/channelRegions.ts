// 仅用于频道栏展示。跨洲国家只列一次，未知频道保留在“其他”。
export const regions = new Map<string, string>();
for (const [name, ids] of Object.entries({
  亚洲: "cn mn kz jp kr in pk th vn id ir tr sa",
  欧洲: "ru gb fr de es it pl ua",
  大洋洲: "au nz",
  非洲: "eg ng za ke",
  北美洲: "us ca mx",
  南美洲: "br ar cl",
})) {
  for (const id of ids.split(" ")) regions.set(id, name);
}

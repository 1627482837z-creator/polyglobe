/* 装饰图标随控件文字着色，名称由按钮文字或 aria-label 提供。 */
const strokes = {
  layers: "m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5",
  north: "m12 2 8 19-8-4-8 4zM12 2v15",
  link: "m10 14 4-4M7 12l-2 2a4 4 0 0 0 6 6l4-4a4 4 0 0 0 0-6M17 12l2-2a4 4 0 0 0-6-6l-4 4a4 4 0 0 0 0 6",
  chevronUp: "m6 15 6-6 6 6",
  globe: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18",
  menu: "M4 6h16M4 12h16M4 18h16",
  headlines: "M4 5h16v14H4zM8 9h3v3H8zM15 9h1M15 12h1M8 15.5h8",
  refresh: "M20 5v5h-5M20 10a8 8 0 1 0-.8 6",
  moon: "M20.5 14.4A9 9 0 0 1 9.6 3.5 9 9 0 1 0 20.5 14.4Z",
  sun: "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5",
  orbit: "M18 12a6 6 0 1 1-12 0 6 6 0 1 1 12 0ZM6 12c-8 8-3 10 7 3s12-13 3-8",
  satellite: "m9 5 3 3-4 4-3-3zM16 12l3 3-4 4-3-3zM10 10l4 4M4 15a5 5 0 0 0 5 5M15 4a5 5 0 0 1 5 5",
  close: "M6 6l12 12M18 6 6 18",
  left: "m14.5 5-7 7 7 7",
  right: "m9.5 5 7 7-7 7",
};

export function UiIcon({ name, className }: { name: keyof typeof strokes; className?: string }) {
  return (
    <svg aria-hidden="true" className={className} width="16" height="16" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d={strokes[name]} />
    </svg>
  );
}

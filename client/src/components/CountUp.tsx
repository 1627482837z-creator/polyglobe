import { useCountUp } from "../hooks/useMotion";

/** 数字平滑递增展示：只改显示，不改数据。 */
export default function CountUp({ value }: { value: number }) {
  const display = useCountUp(value);
  return <span>{display}</span>;
}

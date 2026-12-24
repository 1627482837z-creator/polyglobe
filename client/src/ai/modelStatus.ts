/** Honest model status: read-only API state is admission status, not proof of a fresh generation. */
export function modelStateNote(status:{state:string;retryAfterSec?:number}):string {
  const cause:Record<string,string>={
    busy:"模型限流",budget:"调用预算暂满",outage:"模型暂时不可用",
    auth:"模型鉴权失败",refused:"模型拒绝访问",off:"模型未启用",
  };
  return (cause[status.state]??"模型暂时不可用")+
    (status.retryAfterSec? `（约 ${Math.ceil(status.retryAfterSec/60)} 分钟后重试）`:"");
}

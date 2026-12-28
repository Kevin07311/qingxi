export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
// 门店扫码页把这些只读接口指到匿名镜像（/api/public/trace-sites/<code>/...）；登录、预约、签署等仍走原接口。
let apiBase = '';
const mirrored = /^\/(?:overview|work-orders\/[0-9a-f-]{36}(?:\/signature-image\/.*)?|media\/[^/]+|documents\/[^/]+\/[^/]+|reports\/[^/]+\/(?:delivery|corrections|archive)|posting-photos\/[^/]+|posting-records\/[^/]+\/pdf)$/;
export function setApiBase(value: string) { apiBase = value; }
export function assetUrl(path: string) { return '/api' + (mirrored.test(path) ? apiBase : '') + path; }
export async function call<T>(path: string, data?: object): Promise<T> {
  const response = await fetch(assetUrl(path), data === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Qingxi-Request': '1' }, body: JSON.stringify(data),
  });
  const value = await response.json();
  if (!response.ok) throw new ApiError(response.status, value.message ?? '操作暂未完成');
  return value;
}

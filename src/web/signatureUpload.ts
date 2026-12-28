import { ApiError, assetUrl } from './api';

// 手写签名以 PNG 图片上传，返回签署时引用的图片键。
export async function uploadSignature(orderId: string, dataUrl: string) {
  const blob = await (await fetch(dataUrl)).blob();
  const response = await fetch(`/api/work-orders/${orderId}/signature-image`, {
    method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Qingxi-Request': '1' }, body: blob,
  });
  const value = await response.json();
  if (!response.ok) throw new ApiError(response.status, value.message ?? '签名上传未完成');
  return value.key as string;
}

export function signatureImageUrl(orderId: string, key: string) {
  const parts = key.split('/');
  return parts.length === 4 ? assetUrl(`/work-orders/${orderId}/signature-image/${parts[1]}/${parts[2].slice(1)}/${parts[3].replace(/\.png$/, '')}`) : '';
}

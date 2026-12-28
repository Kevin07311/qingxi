// 点位二维码的内容是「扫码核点」页面链接，识别码在链接的 # 之后；也兼容只含识别码的二维码。
// 报告查验二维码（/verify#…）不在此处理。
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function tokenFromScan(text: string) {
  const value = text.trim();
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.pathname.replace(/\/$/, '') !== '/scan') return '';
      return TOKEN.exec(url.hash.slice(1))?.[0] ?? '';
    } catch { return ''; }
  }
  return TOKEN.test(value) ? value : '';
}

export function cameraErrorMessage(cause: unknown) {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/NotAllowedError|Permission denied|PermissionDenied/i.test(message)) return '未获得摄像头权限。请在浏览器或微信的设置中允许使用摄像头后重试，也可以改用手机相机扫描二维码。';
  if (/NotFoundError|DevicesNotFoundError|Requested device not found/i.test(message)) return '没有找到可用的摄像头。请改用手机相机扫描二维码，或手动输入识别码。';
  if (/NotReadableError|TrackStartError|Could not start video source/i.test(message)) return '摄像头暂时无法使用，可能正被其他程序占用。请关闭占用摄像头的程序后重试。';
  if (/insecure|https|getUserMedia/i.test(message)) return '当前访问方式无法调用摄像头，请通过 HTTPS 地址打开后重试。';
  return '摄像头启动失败。请重试，或改用手机相机扫描二维码、手动输入识别码。';
}

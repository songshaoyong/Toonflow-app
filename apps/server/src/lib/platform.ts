// ACT: 一个进程一个宿主，由启动入口声明；子进程默认是独立服务，不继承宿主权限。
let runtimeHost: "server" | "desktop" | "mobile" = "server";

export function setRuntimeHost(host: typeof runtimeHost) {
  runtimeHost = host;
}

// 宿主在启动过程中设置，每次调用读取，不在导入时缓存或初始化配置。
export function getRuntimePlatform() {
  const os = (process.platform as string) === "openharmony" || (process.platform === "linux" && process.env.TOONFLOW_PLATFORM === "ohos") ? "ohos" : process.platform;
  const development = process.env.NODE_ENV === "dev";
  const desktop = runtimeHost === "desktop";
  const mobile = runtimeHost === "mobile";
  const desktopSystem = process.platform === "win32" || process.platform === "darwin";
  // Linux 本机开发（如沙雕画布本机部署）显式 opt-in：TOONFLOW_LOCAL_DEV=1 时与桌面系统开发同等对待，
  // 否则 Linux 独立 server 永远 local=false，CLI 供应商（CodeBuddy 等）无法使用。默认不开启，不改变服务器部署边界。
  const nativeDevelopment = development && (desktopSystem || process.env.TOONFLOW_LOCAL_DEV === "1");
  // local 表示本机任意工作目录能力，不代替请求授权。
  const local = desktop || nativeDevelopment;
  // 局域网/Tailscale 部署（如台式机容器经 LAN 地址打开画布）：运维显式用
  // TOONFLOW_ALLOWED_HOSTS=192.168.66.247,100.120.33.80 追加可信 Host，
  // 控制连接与本机校验共用这一份名单；未配置时只有本机回环地址。
  const trustedHosts = (process.env.TOONFLOW_ALLOWED_HOSTS ?? "").split(",").map(host => host.trim()).filter(Boolean);
  const allowedHosts = ["localhost", "127.0.0.1", "[::1]", ...trustedHosts];

  return {
    os, development, desktop, mobile, local,
    nativeDevelopment,
    browserSupported: desktop || development,
    // 独立 Linux 服务仍保留服务器工作区边界；桌面宿主始终限制 Host。
    requiresLocalHost: desktop || nativeDevelopment,
    trustedHosts,
    allowedHosts,
  };
}

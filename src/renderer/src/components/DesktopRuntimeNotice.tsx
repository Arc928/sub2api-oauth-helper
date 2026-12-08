import type { JSX } from "react";
import { Monitor, ShieldCheck } from "lucide-react";

export function DesktopRuntimeNotice(): JSX.Element {
  return (
    <main className="runtime-notice-shell">
      <section className="runtime-notice-card" role="status">
        <div className="brand-mark" style={{ width: 42, height: 42, borderRadius: 11 }}>
          <ShieldCheck size={22} />
        </div>
        <h1 className="page-title">Sub2API OAuth Helper</h1>
        <p className="hint-text">
          当前页面未检测到 Electron 桌面端桥接（<code className="mono">window.oauthHelper</code>）。
          为保障本地凭据与浏览器自动化安全，本应用不监听任何 HTTP 端口，仅通过 Electron 桌面端运行。
        </p>
        <div className="sidebar-security" style={{ marginTop: 4 }}>
          <Monitor size={13} />
          <span>请使用桌面端应用或 npm run dev 启动窗口</span>
        </div>
      </section>
    </main>
  );
}

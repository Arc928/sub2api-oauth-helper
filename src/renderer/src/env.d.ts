/// <reference types="vite/client" />
import type { OAuthHelperApi } from "@shared/ipc";

declare global {
  interface Window {
    oauthHelper?: OAuthHelperApi;
  }
}

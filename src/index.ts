export const APP_NAME = "herbie";
export const APP_VERSION = "0.1.0";

export interface AppInfo {
  readonly name: string;
  readonly version: string;
}

export function getAppInfo(): AppInfo {
  return {
    name: APP_NAME,
    version: APP_VERSION,
  };
}

export function formatVersionBanner(info: AppInfo = getAppInfo()): string {
  return `${info.name} v${info.version}`;
}

import {
  experimental_lazy,
  type PluginAppBuilder,
} from "@get-bb/plugin-sdk/app";

const WeeklyCapsSettings = experimental_lazy(() =>
  import("./caps-settings.js").then((module) => ({
    default: module.WeeklyCapsSettings,
  })),
);

const AccountPoolFooter = experimental_lazy(() =>
  import("./footer.js").then((module) => ({
    default: module.AccountPoolFooter,
  })),
);

export function registerCapsUi(app: PluginAppBuilder): void {
  app.slots.settingsSection({
    id: "weekly-caps",
    component: WeeklyCapsSettings,
  });
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "account-pool",
    label: "Account Pooler",
    icon: "Layers",
    component: AccountPoolFooter,
  });
}

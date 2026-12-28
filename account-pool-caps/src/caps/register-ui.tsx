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

const AccountPicker = experimental_lazy(() =>
  import("./account-picker.js").then((module) => ({
    default: module.AccountPicker,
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
  app.composer.customize({
    id: "account",
    scopes: ["new-thread", "thread"],
    actions: [{ id: "account", component: AccountPicker }],
  });
}

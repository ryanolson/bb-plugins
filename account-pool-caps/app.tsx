import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";
import { registerCapsUi } from "./src/caps/register-ui.js"; // [weekly-caps]

const AccountPoolSettings = experimental_lazy(() =>
  import("./settings-section.js").then((module) => ({
    default: module.AccountPoolSettings,
  })),
);

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "accounts",
    component: AccountPoolSettings,
  });
  registerCapsUi(app); // [weekly-caps]
});

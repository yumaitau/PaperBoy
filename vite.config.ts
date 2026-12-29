import { defineConfig, type Plugin } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";

/**
 * Vinext fetches the script that sends forms on the first click. A deploy removes
 * the files of the version before it, so in every page that was open during one the
 * first button failed. This has it come with the page.
 */
function formsSurviveDeploys(): Plugin {
  const late = /export const loadServerActionClient = \(\) => import\(("[^"]+")\);/;
  let done = false;
  return {
    name: "paperboy:forms-survive-deploys",
    applyToEnvironment: ({ name }) => name === "client",
    transform(code, id) {
      if (!id.includes("vinext-app-capabilities")) return;
      if (!late.test(code)) this.error("Vinext loads its form script in another way now. See vite.config.ts.");
      done = true;
      return {
        code: `import * as serverActionClient from ${late.exec(code)![1]};\n${code.replace(late, "export const loadServerActionClient = async () => serverActionClient;")}`,
        map: null,
      };
    },
    buildEnd(error) {
      if (!error && !done) this.error("Vinext's form script was not found. See vite.config.ts.");
    },
  };
}

export default defineConfig({
  plugins: [
    vinext(),
    formsSurviveDeploys(),
    cloudflare({
      viteEnvironment: {
        name: "rsc",
        childEnvironments: ["ssr"],
      },
    }),
  ],
});

import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  functions: {
    auth: {
      name: "auth api",
      source: "src/index.ts",
      env: {
        KEY_ENCRYPTION_SECRET: {
          value: process.env.KEY_ENCRYPTION_SECRET,
          required: true
        }
      }
    }
  }
});
